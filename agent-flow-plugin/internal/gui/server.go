package gui

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/authcli"
	"modelreporter/agent-flow/internal/autostart"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/parser"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/queue"
	"modelreporter/agent-flow/internal/redact"
	"modelreporter/agent-flow/internal/remote"
	"modelreporter/agent-flow/internal/state"
	syncer "modelreporter/agent-flow/internal/sync"
	"modelreporter/agent-flow/internal/tray"
	"modelreporter/agent-flow/internal/uploader"
)

//go:embed web/*
var webFS embed.FS

const (
	guiConfigFileName  = "gui.json"
	localCookieName    = "mr_local_token"
	maxJSONBodyBytes   = 2 << 20
	remoteAuthCacheTTL = 30 * time.Second
)

// AppVersion is the running client version, optionally overridden at build time via -ldflags.
var AppVersion = "0.3.0"

type cachedRemoteAuth struct {
	cacheKey  string
	checkedAt time.Time
	connected bool
	authMe    *remote.AuthMeResponse
	authError string
}

// GUIConfig describes the active local GUI server metadata persisted in ~/.model-reporter/gui.json.
type GUIConfig struct {
	PID       int    `json:"pid"`
	Port      int    `json:"port"`
	URL       string `json:"url"`
	Token     string `json:"token"`
	Version   string `json:"version,omitempty"`
	StartedAt string `json:"started_at"`
}

// Options configures a local GUI HTTP/SSE Server.
type Options struct {
	HomeDir              string
	UserHome             string
	Addr                 string
	Token                string
	Version              string
	Tray                 tray.Controller
	AutoStartCommand     string
	AutoStartArgs        []string
	OpenBrowser          func(string) error
	OnQuit               func()
	Now                  func() time.Time
	SkipPersistGUIConfig bool
	Language             string
}

type sseClient struct {
	id           int64
	ch           chan sseMessage
	nativeNotify bool
}

type sseMessage struct {
	Event string
	Data  string
}

type hookTargetDTO struct {
	Target           installer.Target `json:"target"`
	ConfigPath       string           `json:"config_path"`
	ConfigPaths      []string         `json:"config_paths,omitempty"`
	AppPath          string           `json:"app_path,omitempty"`
	Variant          string           `json:"variant,omitempty"`
	Detected         bool             `json:"detected"`
	IsCustom         bool             `json:"is_custom,omitempty"`
	CustomAppPath    string           `json:"custom_app_path,omitempty"`
	CustomConfigPath string           `json:"custom_config_path,omitempty"`
	Installed        bool             `json:"installed"`
	Disabled         bool             `json:"disabled,omitempty"`
	Detail           string           `json:"detail"`
	Warning          string           `json:"warning,omitempty"`
}

type hookResultDTO struct {
	Target     installer.Target `json:"target"`
	ConfigPath string           `json:"config_path"`
	Status     string           `json:"status"`
	BackupPath string           `json:"backup_path,omitempty"`
	Message    string           `json:"message"`
}

// Server serves the embedded Desktop Control Center & Consent Popup SPA plus /api/local/* endpoints.
type Server struct {
	homeDir          string
	userHome         string
	addr             string
	token            string
	version          string
	tray             tray.Controller
	autoStartCommand string
	autoStartArgs    []string
	openBrowser      func(string) error
	onQuit           func()
	now              func() time.Time
	skipPersist      bool

	mu                sync.Mutex
	lifecycleCtx      context.Context
	listener          net.Listener
	httpSrv           *http.Server
	port              int
	baseURL           string
	loginBusy         bool
	loginSeq          int64
	loginCancel       context.CancelFunc
	lastAuthSuccessAt time.Time
	lastAuthServerURL string

	bgWG             sync.WaitGroup
	initialConnectMu sync.Mutex
	initialSyncMu    sync.Mutex
	initialSync      initialSyncStatus

	sseMu      sync.Mutex
	sseNextID  int64
	sseClients map[int64]*sseClient

	authCacheMu sync.Mutex
	authCache   cachedRemoteAuth

	scanInflightMu sync.Mutex
	scanInflight   map[string]*inflightScan

	assistant *assistantManager
	updater   *updateManager

	staticFS http.Handler
	mux      *http.ServeMux
}

type initialSyncStatus struct {
	Running        bool   `json:"running"`
	Completed      bool   `json:"completed"`
	Days           int    `json:"days,omitempty"`
	SessionsSynced int    `json:"sessions_synced,omitempty"`
	EventsQueued   int    `json:"events_queued,omitempty"`
	EventsUploaded int    `json:"events_uploaded,omitempty"`
	RemainingQueue int    `json:"remaining_queue,omitempty"`
	Error          string `json:"error,omitempty"`
	CompletedAt    string `json:"completed_at,omitempty"`
}

type inflightScan struct {
	done chan struct{}
	res  syncer.ScanResult
	err  error
}

// GUIConfigPath returns the path to gui.json inside homeDir (or default HomeDir if empty).
func GUIConfigPath(homeDir string) (string, error) {
	if strings.TrimSpace(homeDir) == "" {
		var err error
		homeDir, err = config.HomeDir()
		if err != nil {
			return "", err
		}
	}
	return filepath.Join(filepath.Clean(homeDir), guiConfigFileName), nil
}

// LoadGUIConfig reads gui.json from homeDir.
func LoadGUIConfig(homeDir string) (GUIConfig, error) {
	var cfg GUIConfig
	p, err := GUIConfigPath(homeDir)
	if err != nil {
		return cfg, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, err
	}
	return cfg, nil
}

// SaveGUIConfig atomically writes gui.json with 0600 permissions.
func SaveGUIConfig(homeDir string, cfg GUIConfig) error {
	p, err := GUIConfigPath(homeDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// RemoveGUIConfig removes gui.json only if its token matches expectedToken (or expectedToken is empty).
func RemoveGUIConfig(homeDir, expectedToken string) {
	p, err := GUIConfigPath(homeDir)
	if err != nil {
		return
	}
	if expectedToken != "" {
		cur, err := LoadGUIConfig(homeDir)
		if err != nil || cur.Token != expectedToken {
			return
		}
	}
	_ = os.Remove(p)
}

func generateLocalToken() string {
	var buf [32]byte
	_, _ = rand.Read(buf[:])
	return hex.EncodeToString(buf[:])
}

// NewServer constructs a configured local GUI server ready to Start or serve via Handler().
func NewServer(opts Options) (*Server, error) {
	token := strings.TrimSpace(opts.Token)
	if token == "" {
		token = generateLocalToken()
	}
	addr := strings.TrimSpace(opts.Addr)
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	userHome := strings.TrimSpace(opts.UserHome)
	if userHome == "" {
		userHome, _ = os.UserHomeDir()
	}
	version := strings.TrimSpace(opts.Version)
	if version == "" {
		version = AppVersion
	}
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		return nil, err
	}

	staticFS := http.FileServer(http.FS(sub))
	homeDir := strings.TrimSpace(opts.HomeDir)
	if strings.TrimSpace(opts.Language) != "" {
		i18n.SetPreference(opts.Language)
	} else {
		rawCfg, _ := config.LoadFileFrom(homeDir)
		i18n.SyncFromConfig(rawCfg.Language)
	}

	s := &Server{
		homeDir:          homeDir,
		userHome:         userHome,
		addr:             addr,
		token:            token,
		version:          version,
		tray:             opts.Tray,
		autoStartCommand: strings.TrimSpace(opts.AutoStartCommand),
		autoStartArgs:    opts.AutoStartArgs,
		openBrowser:      opts.OpenBrowser,
		onQuit:           opts.OnQuit,
		now:              nowFn,
		skipPersist:      opts.SkipPersistGUIConfig,
		lifecycleCtx:     context.Background(),
		sseClients:       make(map[int64]*sseClient),
		staticFS:         staticFS,
	}
	s.assistant = newAssistantManager(s)
	s.updater = newUpdateManager(s)
	s.mux = s.buildMux()
	return s, nil
}

// Handler returns the HTTP handler protected by loopback + local token middleware.
func (s *Server) Handler() http.Handler {
	return s.withSecurity(s.mux)
}

// Token returns the per-launch local authentication token.
func (s *Server) Token() string {
	return s.token
}

// Port returns the bound TCP port once Start has succeeded.
func (s *Server) Port() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.port
}

// URL returns the loopback base URL (e.g. "http://127.0.0.1:54321") once Start has succeeded.
func (s *Server) URL() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.baseURL
}

// AppURL builds an authenticated URL pointing to the Control Center tab (if non-empty).
func (s *Server) AppURL(tab string) string {
	base := s.URL()
	if base == "" {
		return ""
	}
	u := base + "/?token=" + url.QueryEscape(s.token)
	if t := strings.TrimPrefix(strings.TrimSpace(tab), "#"); t != "" {
		u += "#" + t
	}
	return u
}

// ConsentURL builds an authenticated URL pointing to the Consent Popup for sessionKey.
func (s *Server) ConsentURL(sessionKey string) string {
	base := s.URL()
	if base == "" {
		return ""
	}
	return base + "/?token=" + url.QueryEscape(s.token) + "&view=consent&session_key=" + url.QueryEscape(sessionKey)
}

// SetTray attaches or replaces the tray controller after server creation.
func (s *Server) SetTray(t tray.Controller) {
	s.mu.Lock()
	s.tray = t
	s.mu.Unlock()
}

// Start binds the loopback TCP listener, persists gui.json, and begins serving HTTP requests.
func (s *Server) Start(ctx context.Context) error {
	ln, err := net.Listen("tcp", s.addr)
	if err != nil {
		return err
	}
	tcpAddr, _ := ln.Addr().(*net.TCPAddr)
	port := 0
	if tcpAddr != nil {
		port = tcpAddr.Port
	}
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)

	httpSrv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	s.mu.Lock()
	if ctx != nil {
		s.lifecycleCtx = ctx
	}
	s.listener = ln
	s.httpSrv = httpSrv
	s.port = port
	s.baseURL = baseURL
	s.mu.Unlock()

	if !s.skipPersist {
		_ = SaveGUIConfig(s.homeDir, GUIConfig{
			PID:       os.Getpid(),
			Port:      port,
			URL:       baseURL,
			Token:     s.token,
			Version:   s.version,
			StartedAt: s.now().UTC().Format(time.RFC3339),
		})
	}

	go func() {
		_ = httpSrv.Serve(ln)
	}()

	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = s.Shutdown(shutCtx)
	}()

	if !s.skipPersist {
		s.bgWG.Add(1)
		go func() {
			defer s.bgWG.Done()
			_ = s.ensureInitialAutoConnect()
			_, _ = s.runInitialSyncIfNeeded(ctx)
		}()
		s.startCodexWatcher(ctx)
		s.startRelayPoller(ctx)
		s.assistant.startScheduler(ctx)
	}

	s.SyncTrayState()
	return nil
}

// Shutdown gracefully stops the HTTP server, closes SSE streams, and removes gui.json.
func (s *Server) Shutdown(ctx context.Context) error {
	s.sseMu.Lock()
	for id, cl := range s.sseClients {
		close(cl.ch)
		delete(s.sseClients, id)
	}
	s.sseMu.Unlock()

	s.mu.Lock()
	srv := s.httpSrv
	s.httpSrv = nil
	s.mu.Unlock()

	if s.assistant != nil {
		s.assistant.shutdown()
	}
	if !s.skipPersist {
		RemoveGUIConfig(s.homeDir, s.token)
	}
	var shutdownErr error
	if srv != nil {
		shutdownErr = srv.Shutdown(ctx)
	}
	bgDone := make(chan struct{})
	go func() {
		s.bgWG.Wait()
		close(bgDone)
	}()
	select {
	case <-bgDone:
	case <-ctx.Done():
	}
	return shutdownErr
}

func (s *Server) lifecycleContext() context.Context {
	s.mu.Lock()
	ctx := s.lifecycleCtx
	s.mu.Unlock()
	if ctx == nil {
		return context.Background()
	}
	return ctx
}

func (s *Server) getInitialSyncStatus() initialSyncStatus {
	s.initialSyncMu.Lock()
	defer s.initialSyncMu.Unlock()
	return s.initialSync
}

func (s *Server) ensureInitialAutoConnect() []string {
	s.initialConnectMu.Lock()
	defer s.initialConnectMu.Unlock()

	pol, err := policy.LoadFrom(s.homeDir)
	if err != nil || pol.InitialConnectDone {
		return nil
	}

	connected := s.autoConnectDetectedAgents()
	if latestPol, loadErr := policy.LoadFrom(s.homeDir); loadErr == nil {
		latestPol.InitialConnectDone = true
		_ = policy.Save(s.homeDir, latestPol)
	}
	if len(connected) > 0 {
		s.notifyStateChanged()
	}
	return connected
}

func (s *Server) triggerInitialSyncAsync(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return
	}
	cfg, err := config.LoadFrom(s.homeDir)
	if err != nil || strings.TrimSpace(cfg.APIKey) == "" || strings.TrimSpace(cfg.ServerURL) == "" || strings.TrimSpace(cfg.InitialSyncAt) != "" {
		return
	}
	s.bgWG.Add(1)
	go func() {
		defer s.bgWG.Done()
		_, _ = s.runInitialSyncIfNeeded(ctx)
	}()
}

func (s *Server) runInitialSyncIfNeeded(ctx context.Context) (initialSyncStatus, bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return s.getInitialSyncStatus(), false
	}

	cfg, err := config.LoadFrom(s.homeDir)
	if err != nil || strings.TrimSpace(cfg.APIKey) == "" || strings.TrimSpace(cfg.ServerURL) == "" || strings.TrimSpace(cfg.InitialSyncAt) != "" {
		return s.getInitialSyncStatus(), false
	}
	pol, _ := policy.LoadFrom(s.homeDir)
	if pol.FrontendEnabled && (pol.UploadMode == policy.ModeManual || policy.IsPaused(pol, s.now().UTC())) {
		return s.getInitialSyncStatus(), false
	}

	s.initialSyncMu.Lock()
	if s.initialSync.Running {
		cur := s.initialSync
		s.initialSyncMu.Unlock()
		return cur, false
	}
	s.initialSync = initialSyncStatus{
		Running: true,
		Days:    syncer.DefaultDays,
	}
	s.initialSyncMu.Unlock()

	s.Broadcast("initial_sync_started", map[string]any{
		"days": syncer.DefaultDays,
	})

	summary, syncErr := syncer.SyncAllLocalSessions(syncer.SyncAllOptions{
		ScanOptions: syncer.ScanOptions{
			HomeDir:  s.homeDir,
			UserHome: s.userHome,
			Config:   cfg,
			Days:     syncer.DefaultDays,
			Now:      s.now,
		},
	})

	var flushRes uploader.FlushResult
	var flushErr error
	if syncErr == nil && summary.EventsQueued > 0 {
		if q, qErr := queue.New(s.homeDir); qErr == nil {
			flushCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
			flushRes, flushErr = uploader.FlushQueue(flushCtx, q, uploader.NewClient(cfg))
			cancel()
		} else {
			flushErr = qErr
		}
	}

	if syncErr == nil && ctx.Err() == nil {
		if latestCfg, loadErr := config.LoadFrom(s.homeDir); loadErr == nil {
			if latestCfg.APIKey == cfg.APIKey && strings.TrimRight(latestCfg.ServerURL, "/") == strings.TrimRight(cfg.ServerURL, "/") {
				latestCfg.InitialSyncAt = s.now().UTC().Format(time.RFC3339)
				_ = config.Save(s.homeDir, latestCfg)
			}
		}
	}

	errMsg := ""
	if syncErr != nil {
		errMsg = syncErr.Error()
	} else if flushErr != nil {
		errMsg = flushErr.Error()
	}

	status := initialSyncStatus{
		Running:        false,
		Completed:      syncErr == nil,
		Days:           syncer.DefaultDays,
		SessionsSynced: summary.SessionsScanned,
		EventsQueued:   summary.EventsQueued,
		EventsUploaded: flushRes.Sent,
		RemainingQueue: flushRes.Remaining,
		Error:          errMsg,
		CompletedAt:    s.now().UTC().Format(time.RFC3339),
	}

	s.initialSyncMu.Lock()
	s.initialSync = status
	s.initialSyncMu.Unlock()

	s.Broadcast("initial_sync_done", status)
	s.notifyStateChanged()
	return status, true
}

// Broadcast pushes an SSE event to all connected clients.
func (s *Server) Broadcast(event string, data any) {
	payload := "{}"
	if data != nil {
		if raw, err := json.Marshal(data); err == nil {
			payload = string(raw)
		}
	}
	msg := sseMessage{Event: event, Data: payload}

	s.sseMu.Lock()
	defer s.sseMu.Unlock()
	for _, cl := range s.sseClients {
		select {
		case cl.ch <- msg:
		default:
			// Drop slow client event rather than blocking callers.
		}
	}
}

func (s *Server) hasNativeNotifyClient() bool {
	s.sseMu.Lock()
	defer s.sseMu.Unlock()
	for _, cl := range s.sseClients {
		if cl.nativeNotify {
			return true
		}
	}
	return false
}

var notifyDesktopFn = assistant.NotifyDesktop

func (s *Server) sendDesktopNotification(title, subtitle, body, tab string, extra map[string]string) {
	if pol, err := policy.LoadFrom(s.homeDir); err == nil && !pol.NotificationsEnabled {
		return
	}
	payload := map[string]any{
		"title":    title,
		"subtitle": subtitle,
		"body":     body,
		"tab":      tab,
	}
	for k, v := range extra {
		if strings.TrimSpace(v) != "" {
			payload[k] = v
		}
	}
	s.Broadcast("desktop_notification", payload)
	if s.hasNativeNotifyClient() {
		return
	}
	notifyDesktopFn(title, subtitle, body)
}

// SyncTrayState refreshes the tray controller tooltip/menu state from disk.
func (s *Server) SyncTrayState() {
	s.mu.Lock()
	t := s.tray
	s.mu.Unlock()
	if t == nil {
		return
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	pol, _ := policy.LoadFrom(s.homeDir)
	pending, _ := policy.ListPendingSessions(s.homeDir)
	qCount := 0
	if q, err := queue.New(s.homeDir); err == nil {
		qCount, _ = q.Count()
	}

	t.UpdateState(tray.State{
		PendingCount: len(pending),
		QueueCount:   qCount,
		UploadMode:   string(pol.UploadMode),
		Paused:       policy.IsPaused(pol, s.now()),
		AutoStart:    autostart.IsEnabled(s.userHome),
		ServerOnline: strings.TrimSpace(cfg.ServerURL) != "" && strings.TrimSpace(cfg.APIKey) != "",
		Language:     i18n.Current(),
	})
}

func (s *Server) buildMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/local/ping", s.handlePing)
	mux.HandleFunc("/api/local/events", s.handleSSE)
	mux.HandleFunc("/api/local/status", s.handleStatus)
	mux.HandleFunc("/api/local/language", s.handleLanguage)
	mux.HandleFunc("/api/local/policy", s.handlePolicy)
	mux.HandleFunc("/api/local/policy/pause", s.handlePolicyPause)
	mux.HandleFunc("/api/local/policy/resume", s.handlePolicyResume)
	mux.HandleFunc("/api/local/policy/project-rule", s.handleProjectRule)
	mux.HandleFunc("/api/local/pending", s.handlePendingList)
	mux.HandleFunc("/api/local/pending/detail", s.handlePendingDetail)
	mux.HandleFunc("/api/local/pending/resolve", s.handlePendingResolve)
	mux.HandleFunc("/api/local/pending/dismiss", s.handlePendingDismiss)
	mux.HandleFunc("/api/local/window/open", s.handleWindowOpen)
	mux.HandleFunc("/api/local/sync/scan", s.handleSyncScan)
	mux.HandleFunc("/api/local/sync/preview", s.handleSyncPreview)
	mux.HandleFunc("/api/local/sync/run", s.handleSyncRun)
	mux.HandleFunc("/api/local/queue/flush", s.handleQueueFlush)
	mux.HandleFunc("/api/local/queue/clear", s.handleQueueClear)
	mux.HandleFunc("/api/local/redact/preview", s.handleRedactPreview)
	mux.HandleFunc("/api/local/remote/overview", s.handleRemoteOverview)
	mux.HandleFunc("/api/local/remote/sessions", s.handleRemoteSessions)
	mux.HandleFunc("/api/local/remote/sessions/detail", s.handleRemoteSessionDetail)
	mux.HandleFunc("/api/local/remote/sessions/batch-delete", s.handleRemoteBatchDelete)
	mux.HandleFunc("/api/local/remote/colleagues", s.handleRemoteColleagues)
	mux.HandleFunc("/api/local/remote/shares", s.handleRemoteShares)
	mux.HandleFunc("/api/local/remote/shares/detail", s.handleRemoteShareDetail)
	mux.HandleFunc("/api/local/remote/shares/ack", s.handleRemoteShareAck)
	mux.HandleFunc("/api/local/remote/shares/artifacts", s.handleRemoteShareArtifacts)
	mux.HandleFunc("/api/local/remote/shares/artifacts/from-path", s.handleRemoteShareArtifactFromPath)
	mux.HandleFunc("/api/local/remote/shares/artifacts/download", s.handleRemoteShareArtifactDownload)
	mux.HandleFunc("/api/local/remote/shares/auto-artifacts", s.handleRemoteShareAutoArtifacts)
	mux.HandleFunc("/api/local/remote/shares/auto-artifacts/abort", s.handleRemoteShareAutoArtifactsAbort)
	mux.HandleFunc("/api/local/relay/analyze-artifacts", s.handleRelayAnalyzeArtifacts)
	mux.HandleFunc("/api/local/relay/analyze-artifacts/abort", s.handleRelayAnalyzeArtifactsAbort)
	mux.HandleFunc("/api/local/relay/launch/options", s.handleRelayLaunchOptions)
	mux.HandleFunc("/api/local/relay/launch", s.handleRelayLaunch)
	mux.HandleFunc("/api/local/remote/search", s.handleRemoteGlobalSearch)
	mux.HandleFunc("/api/local/remote/knowledge", s.handleRemoteKnowledge)
	mux.HandleFunc("/api/local/remote/knowledge/detail", s.handleRemoteKnowledgeDetail)
	mux.HandleFunc("/api/local/remote/share-links", s.handleRemoteShareLinks)
	mux.HandleFunc("/api/local/remote/share-links/artifacts", s.handleRemoteShareLinkArtifacts)
	mux.HandleFunc("/api/local/remote/share-links/artifacts/from-path", s.handleRemoteShareLinkArtifactFromPath)
	mux.HandleFunc("/api/local/sessions/artifacts", s.handleLocalSessionArtifacts)
	mux.HandleFunc("/api/local/auth/login/start", s.handleAuthLoginStart)
	mux.HandleFunc("/api/local/auth/exchange", s.handleAuthExchange)
	mux.HandleFunc("/api/local/deeplink", s.handleDeepLink)
	mux.HandleFunc("/api/local/auth/config", s.handleAuthConfig)
	mux.HandleFunc("/api/local/auth/logout", s.handleAuthLogout)
	mux.HandleFunc("/api/local/hooks/install", s.handleHooksInstall)
	mux.HandleFunc("/api/local/hooks/uninstall", s.handleHooksUninstall)
	mux.HandleFunc("/api/local/mcp/status", s.handleMCPStatus)
	mux.HandleFunc("/api/local/mcp/install", s.handleMCPInstall)
	mux.HandleFunc("/api/local/mcp/uninstall", s.handleMCPUninstall)
	mux.HandleFunc("/api/local/mcp/test", s.handleMCPTest)
	mux.HandleFunc("/api/local/agents/detect", s.handleAgentsDetect)
	mux.HandleFunc("/api/local/agents/config", s.handleAgentsConfig)
	mux.HandleFunc("/api/local/agents/pick-path", s.handleAgentsPickPath)
	mux.HandleFunc("/api/local/autostart", s.handleAutoStart)
	mux.HandleFunc("/api/local/quit", s.handleQuit)
	mux.HandleFunc("/api/local/update/check", s.handleUpdateCheck)
	mux.HandleFunc("/api/local/update/apply", s.handleUpdateApply)
	mux.HandleFunc("/api/local/update/open-download", s.handleUpdateOpenDownload)
	mux.HandleFunc("/api/local/notify/consent", s.handleNotifyConsent)
	mux.HandleFunc("/api/local/assistant/status", s.handleAssistantStatus)
	mux.HandleFunc("/api/local/assistant/config", s.handleAssistantConfig)
	mux.HandleFunc("/api/local/assistant/mcp/sync", s.handleAssistantMCPSync)
	mux.HandleFunc("/api/local/assistant/engine/login", s.handleAssistantEngineLogin)
	mux.HandleFunc("/api/local/assistant/chats", s.handleAssistantChats)
	mux.HandleFunc("/api/local/assistant/chats/detail", s.handleAssistantChatDetail)
	mux.HandleFunc("/api/local/assistant/chat/send", s.handleAssistantChatSend)
	mux.HandleFunc("/api/local/assistant/chat/abort", s.handleAssistantChatAbort)
	mux.HandleFunc("/api/local/assistant/reports", s.handleAssistantReports)
	mux.HandleFunc("/api/local/assistant/reports/detail", s.handleAssistantReportDetail)
	mux.HandleFunc("/api/local/assistant/reports/export", s.handleAssistantReportExport)
	mux.HandleFunc("/api/local/assistant/reports/generate", s.handleAssistantReportGenerate)
	mux.HandleFunc("/", s.handleStatic)
	return mux
}

// =========================================================
// Security Middleware
// =========================================================

func isLoopbackHost(hostport string) bool {
	host := strings.TrimSpace(hostport)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") || host == "127.0.0.1" || host == "::1" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func (s *Server) validToken(candidate string) bool {
	if candidate == "" || s.token == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(s.token)) == 1
}

func (s *Server) isAuthenticated(r *http.Request) (bool, bool) {
	if s.validToken(strings.TrimSpace(r.Header.Get("X-Local-Token"))) {
		return true, false
	}
	if c, err := r.Cookie(localCookieName); err == nil && s.validToken(strings.TrimSpace(c.Value)) {
		return true, false
	}
	if qTok := strings.TrimSpace(r.URL.Query().Get("token")); s.validToken(qTok) {
		return true, true
	}
	return false, false
}

func (s *Server) withSecurity(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "" && !isLoopbackHost(r.Host) {
			writeError(w, http.StatusForbidden, "forbidden host")
			return
		}
		if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" && origin != "null" {
			u, err := url.Parse(origin)
			if err != nil || !isLoopbackHost(u.Host) {
				writeError(w, http.StatusForbidden, "forbidden origin")
				return
			}
			// If both Host and Origin specify a port, ensure they match to prevent cross-port local CSRF.
			if r.Host != "" {
				_, reqPort, _ := net.SplitHostPort(r.Host)
				_, orgPort, _ := net.SplitHostPort(u.Host)
				if reqPort != "" && orgPort != "" && reqPort != orgPort {
					writeError(w, http.StatusForbidden, "origin port mismatch")
					return
				}
			}
		}

		isAPI := strings.HasPrefix(r.URL.Path, "/api/local/")
		authed, fromQuery := s.isAuthenticated(r)

		if fromQuery {
			http.SetCookie(w, &http.Cookie{
				Name:     localCookieName,
				Value:    s.token,
				Path:     "/",
				HttpOnly: true,
				SameSite: http.SameSiteStrictMode,
			})
		}

		if isAPI && !authed {
			writeError(w, http.StatusUnauthorized, "unauthorized: missing or invalid local token")
			return
		}

		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	s.staticFS.ServeHTTP(w, r)
}

// =========================================================
// JSON Helpers
// =========================================================

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

func writeRemoteError(w http.ResponseWriter, err error) {
	if errors.Is(err, remote.ErrNoServerURL) {
		writeError(w, http.StatusBadRequest, i18n.Pick("尚未配置服务端地址，请先在“账号与连接设置”中登录或配置 Server URL", "Server URL is not configured. Please sign in or configure Server URL in Settings first."))
		return
	}
	var apiErr *remote.APIError
	if errors.As(err, &apiErr) {
		status := apiErr.StatusCode
		if status < 400 || status >= 600 {
			status = http.StatusBadGateway
		}
		writeError(w, status, apiErr.Message)
		return
	}
	writeError(w, http.StatusBadGateway, err.Error())
}

func decodeJSONBody(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	return json.Unmarshal(raw, dst)
}

// =========================================================
// SSE Endpoint
// =========================================================

func (s *Server) handleSSE(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	nativeNotify := r.URL.Query().Get("native_notify") == "1"

	s.sseMu.Lock()
	s.sseNextID++
	id := s.sseNextID
	cl := &sseClient{id: id, ch: make(chan sseMessage, 32), nativeNotify: nativeNotify}
	s.sseClients[id] = cl
	s.sseMu.Unlock()

	defer func() {
		s.sseMu.Lock()
		if cur, exists := s.sseClients[id]; exists && cur == cl {
			delete(s.sseClients, id)
			close(cl.ch)
		}
		s.sseMu.Unlock()
	}()

	_, _ = fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case msg, open := <-cl.ch:
			if !open {
				return
			}
			_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", msg.Event, msg.Data)
			flusher.Flush()
		case <-heartbeat.C:
			_, _ = fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

// =========================================================
// Status & Policy Handlers
// =========================================================

func policyOverridesToInstaller(pol policy.Policy) map[installer.Target]installer.TargetOverride {
	if len(pol.AgentOverrides) == 0 {
		return nil
	}
	out := make(map[installer.Target]installer.TargetOverride, len(pol.AgentOverrides))
	for k, ov := range pol.AgentOverrides {
		t := installer.Target(strings.ToLower(strings.TrimSpace(k)))
		if t == "" {
			continue
		}
		out[t] = installer.TargetOverride{
			AppPath:    ov.AppPath,
			ConfigPath: ov.ConfigPath,
			IsCustom:   !ov.AutoScan && (strings.TrimSpace(ov.AppPath) != "" || strings.TrimSpace(ov.ConfigPath) != ""),
		}
	}
	return out
}

func shouldEnableSystemDiscovery(userHome string) bool {
	trimmed := strings.TrimSpace(userHome)
	if trimmed == "" {
		return true
	}
	osHome, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(osHome) == "" {
		return false
	}
	return equalFilePath(trimmed, osHome)
}

func customAgentConfigDirFromPolicy(pol policy.Policy, agent model.AgentType) string {
	if len(pol.AgentOverrides) == 0 {
		return ""
	}
	ov, ok := pol.AgentOverrides[strings.ToLower(strings.TrimSpace(string(agent)))]
	if !ok {
		return ""
	}
	cfgPath := strings.TrimSpace(ov.ConfigPath)
	if cfgPath == "" {
		return ""
	}
	dir := filepath.Clean(cfgPath)
	if strings.HasSuffix(strings.ToLower(dir), ".json") {
		dir = filepath.Dir(dir)
	}
	if agent == model.AgentAntigravity && strings.EqualFold(filepath.Base(dir), "config") {
		dir = filepath.Dir(dir)
	}
	return dir
}

func (s *Server) installerOptions(targets []installer.Target) installer.Options {
	pol, _ := policy.LoadFrom(s.homeDir)
	return installer.Options{
		HomeDir:         s.userHome,
		Targets:         targets,
		Overrides:       policyOverridesToInstaller(pol),
		EnableDiscovery: shouldEnableSystemDiscovery(s.userHome),
	}
}

func doctorItemsToDTOs(items []installer.DoctorItem) []hookTargetDTO {
	if len(items) == 0 {
		return []hookTargetDTO{}
	}
	out := make([]hookTargetDTO, len(items))
	for i, it := range items {
		var warning string
		if it.BinaryMissing || strings.Contains(it.Detail, "warning:") || strings.Contains(it.Detail, "警告：") {
			warning = it.Detail
		} else if it.Installed {
			for _, p := range installer.ExtractBinaryPathsFromDetail(it.Detail) {
				if installer.IsAppTranslocationOrBundlePath(p) {
					warning = i18n.Pick(
						"检测到连接配置指向临时或应用包内路径（易受系统隔离限制失效），请重新开关连接以自动修复",
						"Hook config points to a temporary or app-bundle path that may break under OS quarantine; toggle reconnect to repair automatically.",
					)
					break
				}
			}
		}
		out[i] = hookTargetDTO{
			Target:           it.Target,
			ConfigPath:       it.ConfigPath,
			ConfigPaths:      it.ConfigPaths,
			AppPath:          it.AppPath,
			Variant:          it.Variant,
			Detected:         it.Detected,
			IsCustom:         it.IsCustom,
			CustomAppPath:    it.CustomAppPath,
			CustomConfigPath: it.CustomConfigPath,
			Installed:        it.Installed,
			Detail:           it.Detail,
			Warning:          warning,
		}
	}
	return out
}

func (s *Server) mcpOptions(targets []installer.Target, cfg config.Config, pol policy.Policy) installer.MCPOptions {
	return installer.MCPOptions{
		HomeDir:         s.userHome,
		Targets:         targets,
		Endpoint:        installer.BuildMCPEndpoint(cfg.ServerURL),
		APIKey:          strings.TrimSpace(cfg.APIKey),
		Overrides:       policyOverridesToInstaller(pol),
		EnableDiscovery: shouldEnableSystemDiscovery(s.userHome),
	}
}

func (s *Server) mcpStatusDTOs(cfg config.Config, pol policy.Policy) []installer.MCPStatusItem {
	items, err := installer.MCPStatus(s.mcpOptions(installer.AllTargets(), cfg, pol))
	if err != nil {
		return []installer.MCPStatusItem{}
	}
	for i := range items {
		if pol.IsAgentDisabled(string(items[i].Target)) {
			items[i].AgentDisabled = true
		}
	}
	return items
}

func (s *Server) doctorDTOs() []hookTargetDTO {
	items, err := installer.Doctor(s.installerOptions(installer.AllTargets()))
	if err != nil {
		return []hookTargetDTO{}
	}
	out := doctorItemsToDTOs(items)
	pol, _ := policy.LoadFrom(s.homeDir)
	for i := range out {
		if pol.IsAgentDisabled(string(out[i].Target)) {
			out[i].Disabled = true
		}
	}
	return out
}

func (s *Server) handlePing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"pid":     os.Getpid(),
		"version": s.version,
	})
}

func (s *Server) invalidateAuthCache() {
	s.authCacheMu.Lock()
	s.authCache = cachedRemoteAuth{}
	s.authCacheMu.Unlock()
}

func (s *Server) checkRemoteAuthStatus(ctx context.Context, cfg config.Config, forceRefresh bool) (bool, *remote.AuthMeResponse, string) {
	serverURL := strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	apiKey := strings.TrimSpace(cfg.APIKey)
	if serverURL == "" || apiKey == "" {
		return false, nil, ""
	}

	cacheKey := serverURL + "|" + apiKey
	now := s.now()
	if !forceRefresh {
		s.authCacheMu.Lock()
		cached := s.authCache
		s.authCacheMu.Unlock()
		if cached.cacheKey == cacheKey && !cached.checkedAt.IsZero() && now.Sub(cached.checkedAt) < remoteAuthCacheTTL {
			return cached.connected, cached.authMe, cached.authError
		}
	}

	rc := remote.NewClient(cfg)
	rc.HTTPClient = &http.Client{Timeout: 6 * time.Second}

	var connected bool
	var authMe *remote.AuthMeResponse
	var authErrStr string

	me, err := rc.GetAuthMe(ctx)
	if err == nil {
		authMe = me
		connected = me.Authenticated || !me.LoginRequired
		if !connected && strings.HasPrefix(apiKey, "mr_ing_") {
			if health, hErr := rc.GetHealth(ctx); hErr == nil && health != nil && health.Status == "ok" {
				connected = true
			} else if hErr != nil {
				authErrStr = hErr.Error()
			} else {
				authErrStr = i18n.Pick("服务端健康检查未就绪", "server health check not ready")
			}
		} else if !connected {
			authErrStr = i18n.Pick("API Key 无效或未通过认证", "invalid or unauthorized API key")
		}
	} else if strings.HasPrefix(apiKey, "mr_ing_") {
		if health, hErr := rc.GetHealth(ctx); hErr == nil && health != nil && health.Status == "ok" {
			connected = true
		} else {
			authErrStr = err.Error()
		}
	} else {
		authErrStr = err.Error()
	}

	s.authCacheMu.Lock()
	s.authCache = cachedRemoteAuth{
		cacheKey:  cacheKey,
		checkedAt: s.now(),
		connected: connected,
		authMe:    authMe,
		authError: authErrStr,
	}
	s.authCacheMu.Unlock()

	return connected, authMe, authErrStr
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	cfg, _ := config.LoadFrom(s.homeDir)
	rawCfg, _ := config.LoadFileFrom(s.homeDir)
	pol, _ := policy.LoadFrom(s.homeDir)
	pending, _ := policy.ListPendingSessions(s.homeDir)
	qCount := 0
	if q, err := queue.New(s.homeDir); err == nil {
		qCount, _ = q.Count()
	}

	forceRefresh := r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true")
	connected, authMe, authErrStr := s.checkRemoteAuthStatus(r.Context(), cfg, forceRefresh)

	writeJSON(w, http.StatusOK, map[string]any{
		"connected":               connected,
		"version":                 s.version,
		"arch":                    runtime.GOARCH,
		"server_url":              cfg.ServerURL,
		"default_server_url":      config.DefaultServerURL,
		"server_url_env_override": strings.TrimSpace(os.Getenv(config.EnvServerURL)) != "",
		"org":                     cfg.Org,
		"employee":                cfg.Employee,
		"queue_count":             qCount,
		"pending_count":           len(pending),
		"policy":                  pol,
		"hook_targets":            s.doctorDTOs(),
		"mcp_targets":             s.mcpStatusDTOs(cfg, pol),
		"autostart":               autostart.IsEnabled(s.userHome),
		"os":                      runtime.GOOS,
		"language":                rawCfg.Language,
		"resolved_language":       i18n.Current(),
		"auth_me":                 authMe,
		"auth_error":              authErrStr,
		"initial_sync":            s.getInitialSyncStatus(),
	})
}

func (s *Server) handleLanguage(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		rawCfg, _ := config.LoadFileFrom(s.homeDir)
		writeJSON(w, http.StatusOK, map[string]any{
			"language":          rawCfg.Language,
			"resolved_language": i18n.Current(),
		})
	case http.MethodPost, http.MethodPut:
		var body struct {
			Language string `json:"language"`
		}
		if err := decodeJSONBody(r, &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		norm, ok := i18n.ParsePreference(body.Language)
		if !ok {
			writeError(w, http.StatusBadRequest, i18n.Pick("不支持的语言设置，请选择 auto、zh-CN 或 en", "unsupported language setting; expected auto, zh-CN, or en"))
			return
		}
		cfg, err := config.LoadFileFrom(s.homeDir)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		cfg.Language = norm
		if err := config.Save(s.homeDir, cfg); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		i18n.SetPreference(norm)
		s.notifyStateChanged()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                true,
			"language":          cfg.Language,
			"resolved_language": i18n.Current(),
		})
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handlePolicy(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		pol, err := policy.LoadFrom(s.homeDir)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, pol)
	case http.MethodPut, http.MethodPost:
		cur, err := policy.LoadFrom(s.homeDir)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		var req policy.Policy
		var rawMap map[string]json.RawMessage
		if r.Body != nil {
			rawBytes, readErr := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes))
			if readErr != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON body")
				return
			}
			if len(strings.TrimSpace(string(rawBytes))) > 0 {
				if err := json.Unmarshal(rawBytes, &req); err != nil {
					writeError(w, http.StatusBadRequest, "invalid JSON body")
					return
				}
				_ = json.Unmarshal(rawBytes, &rawMap)
			}
		}
		if req.UploadMode != "" {
			switch req.UploadMode {
			case policy.ModeAsk, policy.ModeAuto, policy.ModeManual:
				cur.UploadMode = req.UploadMode
			default:
				writeError(w, http.StatusBadRequest, "invalid upload_mode")
				return
			}
		}
		cur.FrontendEnabled = true
		if _, hasBox := rawMap["default_allow_project_box"]; hasBox {
			cur.DefaultAllowProjectBox = req.DefaultAllowProjectBox
		}
		if _, hasNotify := rawMap["notifications_enabled"]; hasNotify {
			cur.NotificationsEnabled = req.NotificationsEnabled
		}
		if req.OnboardingCompleted {
			cur.OnboardingCompleted = true
		}
		if _, hasMCPDismiss := rawMap["mcp_prompt_dismissed"]; hasMCPDismiss {
			cur.MCPPromptDismissed = req.MCPPromptDismissed
		}
		if req.PausedUntil != "" {
			cur.PausedUntil = req.PausedUntil
		}
		if req.CustomRedactTerms != nil {
			cur.CustomRedactTerms = cleanTerms(req.CustomRedactTerms)
		}
		if req.ProjectRules != nil {
			cur.ProjectRules = req.ProjectRules
		}
		if req.SessionDecisions != nil {
			cur.SessionDecisions = req.SessionDecisions
		}
		if err := policy.Save(s.homeDir, cur); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.notifyStateChanged()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "policy": cur})
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func cleanTerms(terms []string) []string {
	out := make([]string, 0, len(terms))
	seen := make(map[string]bool)
	for _, t := range terms {
		trimmed := strings.TrimSpace(t)
		if trimmed != "" && !seen[trimmed] {
			seen[trimmed] = true
			out = append(out, trimmed)
		}
	}
	return out
}

func (s *Server) handlePolicyPause(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Minutes int `json:"minutes"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if body.Minutes <= 0 {
		body.Minutes = 60
	}
	pol, err := policy.LoadFrom(s.homeDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	pol.FrontendEnabled = true
	pol.PausedUntil = s.now().UTC().Add(time.Duration(body.Minutes) * time.Minute).Format(time.RFC3339)
	if err := policy.Save(s.homeDir, pol); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "policy": pol})
}

func (s *Server) handlePolicyResume(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	pol, err := policy.LoadFrom(s.homeDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	pol.PausedUntil = ""
	if err := policy.Save(s.homeDir, pol); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "policy": pol})
}

func (s *Server) handleProjectRule(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		var body struct {
			Path        string              `json:"path"`
			ProjectKey  string              `json:"project_key"`
			ProjectName string              `json:"project_name"`
			Decision    policy.RuleDecision `json:"decision"`
		}
		if err := decodeJSONBody(r, &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		if strings.TrimSpace(body.Path) == "" && strings.TrimSpace(body.ProjectKey) == "" {
			writeError(w, http.StatusBadRequest, "path or project_key is required")
			return
		}
		switch body.Decision {
		case policy.DecisionAllow, policy.DecisionDeny, policy.DecisionAsk:
		default:
			writeError(w, http.StatusBadRequest, "decision must be allow, ask, or deny")
			return
		}
		pol, err := policy.LoadFrom(s.homeDir)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		pol.FrontendEnabled = true
		policy.UpsertProjectRule(&pol, policy.ProjectRule{
			Path:        body.Path,
			ProjectKey:  body.ProjectKey,
			ProjectName: body.ProjectName,
			Decision:    body.Decision,
			UpdatedAt:   s.now().UTC().Format(time.RFC3339),
		})
		if err := policy.Save(s.homeDir, pol); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.notifyStateChanged()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "policy": pol})
	case http.MethodDelete:
		var body struct {
			Path       string `json:"path"`
			ProjectKey string `json:"project_key"`
		}
		_ = decodeJSONBody(r, &body)
		target := strings.TrimSpace(body.Path)
		if target == "" {
			target = strings.TrimSpace(body.ProjectKey)
		}
		if target == "" {
			target = strings.TrimSpace(r.URL.Query().Get("path"))
		}
		if target == "" {
			target = strings.TrimSpace(r.URL.Query().Get("project_key"))
		}
		if target == "" {
			writeError(w, http.StatusBadRequest, "path or project_key is required")
			return
		}
		pol, err := policy.LoadFrom(s.homeDir)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		removed := policy.RemoveProjectRule(&pol, target)
		if !removed && strings.TrimSpace(body.ProjectKey) != "" {
			removed = policy.RemoveProjectRule(&pol, body.ProjectKey)
		}
		if err := policy.Save(s.homeDir, pol); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.notifyStateChanged()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": removed, "policy": pol})
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// =========================================================
// Pending Consent Handlers
// =========================================================

func (s *Server) handlePendingList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	list, err := policy.ListPendingSessions(s.homeDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pending": list})
}

func (s *Server) handlePendingDetail(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	key := strings.TrimSpace(r.URL.Query().Get("session_key"))
	if key == "" {
		writeError(w, http.StatusBadRequest, "session_key is required")
		return
	}
	ps, events, err := policy.GetPendingSession(s.homeDir, key)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	pol, _ := policy.LoadFrom(s.homeDir)
	rawCfg, _ := config.LoadFileFrom(s.homeDir)
	writeJSON(w, http.StatusOK, map[string]any{
		"session":           ps,
		"events":            events,
		"policy":            pol,
		"language":          rawCfg.Language,
		"resolved_language": i18n.Current(),
	})
}

func (s *Server) handlePendingResolve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		SessionKey      string              `json:"session_key"`
		AllowSession    bool                `json:"allow_session"`
		ProjectDecision policy.RuleDecision `json:"project_decision"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	key := strings.TrimSpace(body.SessionKey)
	if key == "" {
		writeError(w, http.StatusBadRequest, "session_key is required")
		return
	}
	switch body.ProjectDecision {
	case "", policy.DecisionAllow, policy.DecisionDeny, policy.DecisionAsk:
	default:
		writeError(w, http.StatusBadRequest, "invalid project_decision")
		return
	}

	q, err := queue.New(s.homeDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	enqueued, err := policy.ResolvePendingSession(s.homeDir, key, body.AllowSession, body.ProjectDecision, q, s.now())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, err.Error())
		} else {
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}

	if body.AllowSession && enqueued > 0 {
		go func() {
			cfg, cfgErr := config.LoadFrom(s.homeDir)
			if cfgErr != nil || strings.TrimSpace(cfg.ServerURL) == "" {
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			_, _ = uploader.FlushQueue(ctx, q, uploader.NewClient(cfg))
			s.notifyStateChanged()
		}()
	}

	pending, _ := policy.ListPendingSessions(s.homeDir)
	pol, _ := policy.LoadFrom(s.homeDir)

	s.Broadcast("consent_resolved", map[string]any{
		"session_key":      key,
		"allow_session":    body.AllowSession,
		"project_decision": body.ProjectDecision,
	})
	s.notifyStateChanged()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"enqueued_count": enqueued,
		"pending_count":  len(pending),
		"policy":         pol,
	})
}

// =========================================================
// Local Scan, Preview, Selective Sync, Queue & Redact
// =========================================================

func (s *Server) handleSyncScan(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Days        int      `json:"days"`
		StartDate   string   `json:"start_date"`
		EndDate     string   `json:"end_date"`
		TzOffset    *int     `json:"tz_offset"`
		TzOffsetMin *int     `json:"tz_offset_min"`
		Targets     []string `json:"targets"`
		Query       string   `json:"query"`
		Project     string   `json:"project"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	tzOffsetMin := 0
	if body.TzOffsetMin != nil {
		tzOffsetMin = *body.TzOffsetMin
	} else if body.TzOffset != nil {
		tzOffsetMin = *body.TzOffset
	} else if ptr := parseQueryTzOffset(r.URL.Query()); ptr != nil {
		tzOffsetMin = *ptr
	}

	var parsedTargets []installer.Target
	skipLocalScan := false
	pol, _ := policy.LoadFrom(s.homeDir)
	if len(body.Targets) > 0 {
		var err error
		parsedTargets, err = installer.ParseTargets(strings.Join(body.Targets, ","))
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	} else {
		docOpts := s.installerOptions(installer.AllTargets())
		docOpts.SkipAppDiscovery = true
		if items, docErr := installer.Doctor(docOpts); docErr == nil {
			var installedTargets []installer.Target
			disabledCount := 0
			for _, it := range items {
				if pol.IsAgentDisabled(string(it.Target)) {
					disabledCount++
					continue
				}
				if it.Installed {
					installedTargets = append(installedTargets, it.Target)
				}
			}
			if len(installedTargets) > 0 {
				parsedTargets = installedTargets
			} else if disabledCount > 0 {
				skipLocalScan = true
			}
		}
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	scanOpts := syncer.ScanOptions{
		HomeDir:       s.homeDir,
		UserHome:      s.userHome,
		Config:        cfg,
		Days:          body.Days,
		StartDate:     body.StartDate,
		EndDate:       body.EndDate,
		TzOffsetMin:   tzOffsetMin,
		Targets:       parsedTargets,
		SkipLocalScan: skipLocalScan,
		Query:         body.Query,
		Project:       body.Project,
		Now:           s.now,
	}
	res, err := s.runScanSingleflight(r.Context(), scanOpts)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func scanSingleflightKey(opts syncer.ScanOptions) string {
	targetStrs := make([]string, len(opts.Targets))
	for i, t := range opts.Targets {
		targetStrs[i] = string(t)
	}
	return fmt.Sprintf("%s|%s|%d|%d|%s|%t|%s|%s",
		strings.TrimSpace(opts.StartDate),
		strings.TrimSpace(opts.EndDate),
		opts.Days,
		opts.TzOffsetMin,
		strings.Join(targetStrs, ","),
		opts.SkipLocalScan,
		strings.TrimSpace(opts.Query),
		strings.TrimSpace(opts.Project),
	)
}

func (s *Server) runScanSingleflight(ctx context.Context, opts syncer.ScanOptions) (syncer.ScanResult, error) {
	key := scanSingleflightKey(opts)
	s.scanInflightMu.Lock()
	if s.scanInflight == nil {
		s.scanInflight = make(map[string]*inflightScan)
	}
	if existing, ok := s.scanInflight[key]; ok {
		s.scanInflightMu.Unlock()
		select {
		case <-existing.done:
			return existing.res, existing.err
		case <-ctx.Done():
			return syncer.ScanResult{}, ctx.Err()
		}
	}
	call := &inflightScan{done: make(chan struct{})}
	s.scanInflight[key] = call
	s.scanInflightMu.Unlock()

	call.res, call.err = syncer.ScanLocalSessions(opts)

	s.scanInflightMu.Lock()
	delete(s.scanInflight, key)
	s.scanInflightMu.Unlock()
	close(call.done)

	return call.res, call.err
}

func (s *Server) handleSyncPreview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		SessionKey  string   `json:"session_key"`
		CustomTerms []string `json:"custom_terms"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(body.SessionKey) == "" {
		writeError(w, http.StatusBadRequest, "session_key is required")
		return
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	preview, err := syncer.PreviewLocalSession(syncer.ScanOptions{
		HomeDir:  s.homeDir,
		UserHome: s.userHome,
		Config:   cfg,
		Days:     3650,
		Now:      s.now,
	}, body.SessionKey, body.CustomTerms)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, err.Error())
		} else {
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusOK, preview)
}

func (s *Server) handleSyncRun(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		SessionKeys []string `json:"session_keys"`
		Flush       *bool    `json:"flush"`
		CustomTerms []string `json:"custom_terms"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if len(body.SessionKeys) == 0 {
		writeError(w, http.StatusBadRequest, "session_keys must not be empty")
		return
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	summary, err := syncer.SyncSelectedSessions(syncer.SyncSelectedOptions{
		ScanOptions: syncer.ScanOptions{
			HomeDir:  s.homeDir,
			UserHome: s.userHome,
			Config:   cfg,
			Days:     3650,
			Now:      s.now,
		},
		SessionKeys:       body.SessionKeys,
		CustomRedactTerms: body.CustomTerms,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	doFlush := body.Flush == nil || *body.Flush
	var flushRes uploader.FlushResult
	var flushErrMsg string
	if doFlush && summary.EventsQueued > 0 && strings.TrimSpace(cfg.ServerURL) != "" {
		if q, qErr := queue.New(s.homeDir); qErr == nil {
			ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
			res, fErr := uploader.FlushQueue(ctx, q, uploader.NewClient(cfg))
			cancel()
			flushRes = res
			if fErr != nil {
				flushErrMsg = fErr.Error()
			}
		}
	}

	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               flushErrMsg == "",
		"scanned_sessions": summary.SessionsScanned,
		"parsed_events":    summary.TurnsParsed,
		"enqueued_events":  summary.EventsQueued,
		"flushed_events":   flushRes.Sent,
		"remaining_queue":  flushRes.Remaining,
		"flush_error":      flushErrMsg,
		"summary":          summary,
	})
}

func (s *Server) handleQueueFlush(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	cfg, _ := config.LoadFrom(s.homeDir)
	q, err := queue.New(s.homeDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	res, err := uploader.FlushQueue(ctx, q, uploader.NewClient(cfg))
	s.notifyStateChanged()
	if err != nil {
		if errors.Is(err, uploader.ErrNoServerURL) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"flushed":         res.Sent,
		"remaining":       res.Remaining,
		"locked_by_other": res.LockedByOther,
	})
}

func (s *Server) handleQueueClear(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	q, err := queue.New(s.homeDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	items, err := q.List()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	paths := make([]string, len(items))
	for i, it := range items {
		paths[i] = it.Path
	}
	if err := q.Remove(paths); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cleared": len(paths)})
}

func (s *Server) handleRedactPreview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Text        string   `json:"text"`
		CustomTerms []string `json:"custom_terms"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	terms := body.CustomTerms
	if terms == nil {
		pol, _ := policy.LoadFrom(s.homeDir)
		terms = pol.CustomRedactTerms
	}
	out := redact.TextWithTerms(body.Text, terms)
	writeJSON(w, http.StatusOK, map[string]any{
		"redacted_text": out,
		"text":          out,
	})
}

// =========================================================
// Remote Proxy Handlers
// =========================================================

func (s *Server) remoteClient() (*remote.Client, error) {
	cfg, err := config.LoadFrom(s.homeDir)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.ServerURL) == "" {
		return nil, remote.ErrNoServerURL
	}
	return remote.NewClient(cfg), nil
}

func (s *Server) collectDeletedSessionKeys(ctx context.Context, rc *remote.Client, sessionIDs []string) []string {
	pol, _ := policy.LoadFrom(s.homeDir)
	keysSet := make(map[string]bool)
	addKey := func(k string) {
		k = strings.TrimSpace(k)
		if k != "" {
			keysSet[k] = true
		}
	}

	targetSet := make(map[string]bool, len(sessionIDs))
	for _, sid := range sessionIDs {
		sid = strings.TrimSpace(sid)
		if sid == "" {
			continue
		}
		targetSet[sid] = true
		// Match any existing session_decisions entries for this session ID.
		for k, sd := range pol.SessionDecisions {
			if sd.SessionID == sid {
				addKey(k)
			}
		}
		// Resolve exact agent(s) from remote session detail before deletion.
		if rc != nil {
			if det, err := rc.GetSessionDetail(ctx, sid, 1); err == nil && det != nil {
				for _, ag := range det.Session.AgentsUsed {
					addKey(policy.SessionKey(model.AgentType(ag), sid))
				}
				if det.Session.AgentType != "" {
					addKey(policy.SessionKey(model.AgentType(det.Session.AgentType), sid))
				}
			}
		}
	}

	// Fallback: also mark across all known agent types if no agent key was resolved for a session ID,
	// so hooks from any local tool won't re-upload a deleted remote session.
	for sid := range targetSet {
		foundForSID := false
		for k := range keysSet {
			if strings.HasSuffix(k, ":"+sid) {
				foundForSID = true
				break
			}
		}
		if !foundForSID {
			for _, t := range installer.AllTargets() {
				addKey(policy.SessionKey(model.AgentType(t), sid))
			}
		}
	}

	out := make([]string, 0, len(keysSet))
	for k := range keysSet {
		out = append(out, k)
	}
	return out
}

func (s *Server) markRemoteSessionsDeleted(sessionKeys []string) {
	if len(sessionKeys) == 0 {
		return
	}
	pol, err := policy.LoadFrom(s.homeDir)
	if err != nil {
		return
	}
	policy.MarkSessionsDeletedRemote(&pol, sessionKeys, s.now())
	_ = policy.Save(s.homeDir, pol)

	if stStore, err := state.NewStore(s.homeDir); err == nil && stStore != nil {
		for _, sk := range sessionKeys {
			ag, sid, ok := strings.Cut(strings.TrimSpace(sk), ":")
			if !ok || strings.TrimSpace(ag) == "" || strings.TrimSpace(sid) == "" {
				continue
			}
			agent := model.AgentType(strings.TrimSpace(ag))
			st, loadErr := stStore.Load(agent, strings.TrimSpace(sid))
			if loadErr != nil {
				continue
			}
			if st.TurnCount > 0 || st.TranscriptOffset > 0 || st.SyncedTurns != nil {
				st.SetSyncedTurns(0)
				_ = stStore.Save(agent, strings.TrimSpace(sid), st)
			}
		}
	}
}

func parseQueryTzOffset(q url.Values) *int {
	rawTz := strings.TrimSpace(q.Get("tz_offset"))
	if rawTz == "" {
		rawTz = strings.TrimSpace(q.Get("tz_offset_min"))
	}
	if rawTz == "" {
		return nil
	}
	v, err := strconv.Atoi(rawTz)
	if err != nil {
		return nil
	}
	return &v
}

func (s *Server) handleRemoteOverview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	q := r.URL.Query()
	days, _ := strconv.Atoi(strings.TrimSpace(q.Get("days")))
	mineRaw := strings.TrimSpace(q.Get("mine_only"))
	mineOnly := mineRaw == "1" || strings.EqualFold(mineRaw, "true")
	res, err := rc.GetDashboardOverview(r.Context(), remote.DashboardOverviewOptions{
		Days:        days,
		StartDate:   strings.TrimSpace(q.Get("start_date")),
		EndDate:     strings.TrimSpace(q.Get("end_date")),
		TzOffsetMin: parseQueryTzOffset(q),
		MineOnly:    mineOnly,
	})
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRemoteSessions(w http.ResponseWriter, r *http.Request) {
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}

	switch r.Method {
	case http.MethodGet:
		q := r.URL.Query()
		days, _ := strconv.Atoi(strings.TrimSpace(q.Get("days")))
		limit, _ := strconv.Atoi(strings.TrimSpace(q.Get("limit")))
		tzOffsetPtr := parseQueryTzOffset(q)
		mineRaw := strings.TrimSpace(q.Get("mine_only"))
		mineOnly := mineRaw == "1" || strings.EqualFold(mineRaw, "true")
		res, err := rc.ListSessions(r.Context(), remote.ListSessionsOptions{
			Days:        days,
			StartDate:   q.Get("start_date"),
			EndDate:     q.Get("end_date"),
			TzOffsetMin: tzOffsetPtr,
			Agent:       q.Get("agent"),
			Project:     q.Get("project"),
			Query:       q.Get("q"),
			Limit:       limit,
			MineOnly:    mineOnly,
			EmployeeID:  strings.TrimSpace(q.Get("employee_id")),
		})
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	case http.MethodDelete:
		sid := strings.TrimSpace(r.URL.Query().Get("session_id"))
		if sid == "" {
			writeError(w, http.StatusBadRequest, "session_id is required")
			return
		}
		keysToMark := s.collectDeletedSessionKeys(r.Context(), rc, []string{sid})
		res, err := rc.DeleteSession(r.Context(), sid)
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		s.markRemoteSessionsDeleted(keysToMark)
		s.notifyStateChanged()
		writeJSON(w, http.StatusOK, res)
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleRemoteSessionDetail(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	sid := strings.TrimSpace(r.URL.Query().Get("session_id"))
	if sid == "" {
		writeError(w, http.StatusBadRequest, "session_id is required")
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	res, err := rc.GetSessionDetail(r.Context(), sid, limit)
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRemoteBatchDelete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	var body struct {
		SessionIDs []string `json:"session_ids"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if len(body.SessionIDs) == 0 {
		writeError(w, http.StatusBadRequest, "session_ids must not be empty")
		return
	}

	preResolved := make(map[string][]string, len(body.SessionIDs))
	for _, sid := range body.SessionIDs {
		sid = strings.TrimSpace(sid)
		if sid != "" {
			preResolved[sid] = s.collectDeletedSessionKeys(r.Context(), rc, []string{sid})
		}
	}

	res, err := rc.BatchDeleteSessions(r.Context(), body.SessionIDs)
	if err != nil {
		writeRemoteError(w, err)
		return
	}

	var keysToMark []string
	for _, item := range res.Results {
		if item.OK {
			keysToMark = append(keysToMark, preResolved[item.SessionID]...)
		}
	}
	if len(res.Results) == 0 && res.DeletedSessions > 0 {
		for _, sid := range body.SessionIDs {
			keysToMark = append(keysToMark, preResolved[strings.TrimSpace(sid)]...)
		}
	}
	s.markRemoteSessionsDeleted(keysToMark)
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRemoteColleagues(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	res, err := rc.ListColleagues(r.Context(), r.URL.Query().Get("enterprise_id"))
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func enrichShareMCPPrompt(prompt, serverURL, apiKey string, includeAPIKey bool) string {
	trimmed := strings.TrimSpace(prompt)
	if trimmed == "" {
		return prompt
	}
	base := strings.TrimRight(strings.TrimSpace(serverURL), "/")
	endpoint := i18n.Pick("<AgentFlow 服务地址>/mcp", "<AgentFlow Server URL>/mcp")
	if base != "" {
		endpoint = base + "/mcp"
	}
	const tokenPlaceholderZH = "<你的个人 API Key (mr_pat_...)>"
	const tokenPlaceholderEN = "<Your Personal API Key (mr_pat_...)>"
	token := i18n.Pick(tokenPlaceholderZH, tokenPlaceholderEN)
	if includeAPIKey && strings.TrimSpace(apiKey) != "" {
		token = strings.TrimSpace(apiKey)
	}
	if strings.Contains(trimmed, "【AgentFlow MCP 调用配置】") ||
		strings.Contains(trimmed, "【AgentReporter MCP 调用配置】") ||
		strings.Contains(trimmed, "[AgentFlow MCP Configuration]") {
		out := strings.ReplaceAll(trimmed, "<AgentFlow 服务地址>/mcp", endpoint)
		out = strings.ReplaceAll(out, "<AgentReporter 服务地址>/mcp", endpoint)
		out = strings.ReplaceAll(out, "<AgentFlow Server URL>/mcp", endpoint)
		if base != "" {
			out = strings.ReplaceAll(out, "<AgentFlow 服务地址>", base)
			out = strings.ReplaceAll(out, "<AgentReporter 服务地址>", base)
			out = strings.ReplaceAll(out, "<AgentFlow Server URL>", base)
		}
		out = strings.ReplaceAll(out, tokenPlaceholderZH, token)
		out = strings.ReplaceAll(out, tokenPlaceholderEN, token)
		return out
	}
	header := i18n.Pick(
		strings.Join([]string{
			"【AgentFlow MCP 调用配置】",
			"- MCP 地址（Streamable HTTP）：" + endpoint,
			"- 认证请求头：Authorization: Bearer " + token,
			"- 调用方式：优先使用已配置的 agent-flow MCP 工具；若未配置，请直接向上述 MCP 地址发送 POST 请求（JSON-RPC 2.0 tools/call，携带 Authorization: Bearer " + token + " 与 Content-Type: application/json），或在 MCP 配置中添加该 serverUrl 与认证头。",
		}, "\n"),
		strings.Join([]string{
			"[AgentFlow MCP Configuration]",
			"- MCP Endpoint (Streamable HTTP): " + endpoint,
			"- Authorization Header: Authorization: Bearer " + token,
			"- Usage: Prefer your configured agent-flow MCP tools. Otherwise send a POST request to the MCP endpoint above (JSON-RPC 2.0 tools/call with Authorization: Bearer " + token + " and Content-Type: application/json), or add that serverUrl and auth header to your MCP config.",
		}, "\n"),
	)
	return header + "\n\n" + trimmed
}

func (s *Server) handleRemoteShares(w http.ResponseWriter, r *http.Request) {
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	switch r.Method {
	case http.MethodGet:
		q := r.URL.Query()
		limit, _ := strconv.Atoi(strings.TrimSpace(q.Get("limit")))
		res, err := rc.ListShares(r.Context(), remote.ListSharesOptions{
			Box:                q.Get("box"),
			Stage:              q.Get("stage"),
			Project:            q.Get("project"),
			Query:              q.Get("q"),
			UnacknowledgedOnly: q.Get("unacknowledged_only") == "true" || q.Get("unacknowledged_only") == "1",
			IncludeRevoked:     q.Get("include_revoked") == "true" || q.Get("include_revoked") == "1",
			EnterpriseID:       q.Get("enterprise_id"),
			Limit:              limit,
		})
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		for i := range res.Shares {
			res.Shares[i].MCPPrompt = enrichShareMCPPrompt(
				res.Shares[i].MCPPrompt,
				rc.ServerURL,
				rc.APIKey,
				res.Shares[i].IsRecipient,
			)
		}
		writeJSON(w, http.StatusOK, res)
	case http.MethodPost:
		var req remote.CreateShareRequest
		if err := decodeJSONBody(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		share, err := rc.CreateShare(r.Context(), req)
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		if share != nil {
			share.MCPPrompt = enrichShareMCPPrompt(share.MCPPrompt, rc.ServerURL, rc.APIKey, false)
		}
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "share": share})
	case http.MethodDelete:
		shareID := strings.TrimSpace(r.URL.Query().Get("share_id"))
		if shareID == "" {
			writeError(w, http.StatusBadRequest, "share_id is required")
			return
		}
		res, err := rc.RevokeShare(r.Context(), shareID)
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleRemoteShareDetail(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	q := r.URL.Query()
	shareID := strings.TrimSpace(q.Get("share_id"))
	if shareID == "" {
		writeError(w, http.StatusBadRequest, "share_id is required")
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(q.Get("limit")))
	opts := remote.GetShareDetailOptions{Limit: limit}
	if rawInc := strings.TrimSpace(q.Get("include_events")); rawInc != "" {
		val := rawInc != "false" && rawInc != "0"
		opts.IncludeEvents = &val
	}
	if rawRec := strings.TrimSpace(q.Get("record_view")); rawRec != "" {
		val := rawRec != "false" && rawRec != "0"
		opts.RecordView = &val
	}
	res, err := rc.GetShareDetail(r.Context(), shareID, opts)
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	res.Share.MCPPrompt = enrichShareMCPPrompt(res.Share.MCPPrompt, rc.ServerURL, rc.APIKey, res.Share.IsRecipient)
	res.MCPPrompt = enrichShareMCPPrompt(res.MCPPrompt, rc.ServerURL, rc.APIKey, res.Share.IsRecipient)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRemoteShareAck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	var body struct {
		ShareID         string `json:"share_id"`
		MemoryNote      string `json:"memory_note"`
		LinkedSessionID string `json:"linked_session_id"`
		Status          string `json:"status"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(body.ShareID) == "" {
		writeError(w, http.StatusBadRequest, "share_id is required")
		return
	}
	res, err := rc.AckShare(r.Context(), body.ShareID, remote.AckShareRequest{
		MemoryNote:      body.MemoryNote,
		LinkedSessionID: body.LinkedSessionID,
		Status:          body.Status,
	})
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRemoteShareLinks(w http.ResponseWriter, r *http.Request) {
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	switch r.Method {
	case http.MethodGet:
		q := r.URL.Query()
		incRevoked := q.Get("include_revoked") == "true" || q.Get("include_revoked") == "1"
		res, err := rc.ListShareLinks(r.Context(), q.Get("session_id"), incRevoked)
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	case http.MethodPost:
		var req remote.CreateShareLinkRequest
		if err := decodeJSONBody(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		link, err := rc.CreateShareLink(r.Context(), req)
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "link": link})
	case http.MethodDelete:
		linkID := strings.TrimSpace(r.URL.Query().Get("id"))
		if linkID == "" {
			writeError(w, http.StatusBadRequest, "id is required")
			return
		}
		res, err := rc.RevokeShareLink(r.Context(), linkID)
		if err != nil {
			writeRemoteError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

const maxLocalArtifactBytes int64 = 50 << 20

var errLocalArtifactTooLarge = errors.New("artifact exceeds 50MB limit")

type limitArtifactReader struct {
	r   io.Reader
	rem int64
}

func (l *limitArtifactReader) Read(p []byte) (int, error) {
	if l.rem <= 0 {
		var probe [1]byte
		n, err := l.r.Read(probe[:])
		if n > 0 {
			return 0, errLocalArtifactTooLarge
		}
		if err != nil {
			return 0, err
		}
		return 0, io.EOF
	}
	if int64(len(p)) > l.rem {
		p = p[:l.rem]
	}
	n, err := l.r.Read(p)
	l.rem -= int64(n)
	return n, err
}

func (s *Server) handleArtifactUploadAndDelete(
	w http.ResponseWriter,
	r *http.Request,
	idParam string,
	uploadFn func(context.Context, string, io.Reader, remote.UploadArtifactMeta) (*remote.ShareArtifact, error),
	deleteFn func(context.Context, string, string) error,
) {
	q := r.URL.Query()
	parentID := strings.TrimSpace(q.Get(idParam))

	switch r.Method {
	case http.MethodPost:
		if parentID == "" {
			writeError(w, http.StatusBadRequest, idParam+" is required")
			return
		}
		filename := strings.TrimSpace(q.Get("filename"))
		if filename == "" {
			filename = strings.TrimSpace(r.Header.Get("X-Artifact-Filename"))
		}
		if filename == "" {
			writeError(w, http.StatusBadRequest, "filename is required")
			return
		}
		if r.ContentLength > maxLocalArtifactBytes {
			writeError(w, http.StatusRequestEntityTooLarge, "artifact exceeds 50MB limit")
			return
		}
		mimeType := strings.TrimSpace(q.Get("mime_type"))
		if mimeType == "" {
			mimeType = strings.TrimSpace(r.Header.Get("Content-Type"))
		}
		roundNum, _ := strconv.Atoi(strings.TrimSpace(q.Get("round_number")))
		bounded := &limitArtifactReader{
			r:   io.LimitReader(r.Body, maxLocalArtifactBytes+1),
			rem: maxLocalArtifactBytes,
		}
		art, err := uploadFn(r.Context(), parentID, bounded, remote.UploadArtifactMeta{
			FileName:    filename,
			MimeType:    mimeType,
			ContentSize: r.ContentLength,
			Stage:       strings.TrimSpace(q.Get("stage")),
			Note:        strings.TrimSpace(q.Get("note")),
			RoundNumber: roundNum,
		})
		if err != nil {
			if errors.Is(err, errLocalArtifactTooLarge) {
				writeError(w, http.StatusRequestEntityTooLarge, "artifact exceeds 50MB limit")
				return
			}
			writeRemoteError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "artifact": art})
	case http.MethodDelete:
		artifactID := strings.TrimSpace(q.Get("artifact_id"))
		if parentID == "" || artifactID == "" {
			writeError(w, http.StatusBadRequest, idParam+" and artifact_id are required")
			return
		}
		if err := deleteFn(r.Context(), parentID, artifactID); err != nil {
			writeRemoteError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": true, "artifact_id": artifactID})
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleRemoteShareArtifacts(w http.ResponseWriter, r *http.Request) {
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	if r.Method == http.MethodPost {
		q := r.URL.Query()
		shareID := strings.TrimSpace(q.Get("share_id"))
		if shareID == "" {
			writeError(w, http.StatusBadRequest, "share_id is required")
			return
		}
		filename := strings.TrimSpace(q.Get("filename"))
		if filename == "" {
			filename = strings.TrimSpace(r.Header.Get("X-Artifact-Filename"))
		}
		if filename == "" {
			writeError(w, http.StatusBadRequest, "filename is required")
			return
		}
		if r.ContentLength > maxLocalArtifactBytes {
			writeError(w, http.StatusRequestEntityTooLarge, "artifact exceeds 50MB limit")
			return
		}
		mimeType := strings.TrimSpace(q.Get("mime_type"))
		if mimeType == "" {
			mimeType = strings.TrimSpace(r.Header.Get("Content-Type"))
		}
		roundNum, _ := strconv.Atoi(strings.TrimSpace(q.Get("round_number")))
		bounded := &limitArtifactReader{
			r:   io.LimitReader(r.Body, maxLocalArtifactBytes+1),
			rem: maxLocalArtifactBytes,
		}
		res, err := rc.UploadShareArtifactDetailed(r.Context(), shareID, bounded, remote.UploadArtifactMeta{
			FileName:    filename,
			MimeType:    mimeType,
			ContentSize: r.ContentLength,
			Stage:       strings.TrimSpace(q.Get("stage")),
			Note:        strings.TrimSpace(q.Get("note")),
			RoundNumber: roundNum,
		})
		if err != nil {
			if errors.Is(err, errLocalArtifactTooLarge) {
				writeError(w, http.StatusRequestEntityTooLarge, "artifact exceeds 50MB limit")
				return
			}
			writeRemoteError(w, err)
			return
		}
		payload := map[string]any{"ok": true, "artifact": res.Artifact}
		if strings.TrimSpace(res.MCPPrompt) != "" {
			payload["mcp_prompt"] = enrichShareMCPPrompt(res.MCPPrompt, rc.ServerURL, rc.APIKey, false)
		}
		writeJSON(w, http.StatusCreated, payload)
		return
	}
	s.handleArtifactUploadAndDelete(w, r, "share_id", rc.UploadShareArtifact, rc.DeleteShareArtifact)
}

func (s *Server) handleLocalSessionArtifacts(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		SessionID     string   `json:"session_id"`
		SessionIDs    []string `json:"session_ids"`
		WorkspacePath string   `json:"workspace_path"`
		FilesTouched  []string `json:"files_touched"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	sessionIDs := make([]string, 0, len(body.SessionIDs)+1)
	if strings.TrimSpace(body.SessionID) != "" {
		sessionIDs = append(sessionIDs, strings.TrimSpace(body.SessionID))
	}
	sessionIDs = append(sessionIDs, body.SessionIDs...)

	cfg, _ := config.LoadFrom(s.homeDir)
	rc, _ := s.remoteClient()
	res := discoverSessionLocalArtifacts(r.Context(), discoverSessionArtifactsOptions{
		HomeDir:       s.homeDir,
		UserHome:      s.userHome,
		Config:        cfg,
		Now:           s.now,
		SessionIDs:    sessionIDs,
		WorkspacePath: body.WorkspacePath,
		FilesTouched:  body.FilesTouched,
		RemoteClient:  rc,
	})
	writeJSON(w, http.StatusOK, res)
}

func openValidatedArtifactFile(rawPath string) (*os.File, os.FileInfo, string, int, string) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return nil, nil, "", http.StatusBadRequest, "path is required"
	}
	clean := filepath.Clean(trimmed)
	if !filepath.IsAbs(clean) {
		return nil, nil, "", http.StatusBadRequest, "path must be an absolute path"
	}
	info, err := os.Stat(clean)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil, "", http.StatusNotFound, "artifact file does not exist"
		}
		return nil, nil, "", http.StatusBadRequest, err.Error()
	}
	if !info.Mode().IsRegular() {
		return nil, nil, "", http.StatusBadRequest, "path must refer to a regular file"
	}
	if info.Size() <= 0 {
		return nil, nil, "", http.StatusBadRequest, "artifact file is empty"
	}
	if info.Size() > maxLocalArtifactBytes {
		return nil, nil, "", http.StatusRequestEntityTooLarge, "artifact exceeds 50MB limit"
	}
	f, err := os.Open(clean)
	if err != nil {
		return nil, nil, "", http.StatusBadRequest, err.Error()
	}
	return f, info, clean, 0, ""
}

func (s *Server) handleRemoteShareArtifactFromPath(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	var body struct {
		ShareID     string `json:"share_id"`
		Path        string `json:"path"`
		FileName    string `json:"filename"`
		Stage       string `json:"stage"`
		Note        string `json:"note"`
		RoundNumber int    `json:"round_number"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	shareID := strings.TrimSpace(body.ShareID)
	if shareID == "" {
		writeError(w, http.StatusBadRequest, "share_id is required")
		return
	}
	f, info, cleanPath, statusCode, msg := openValidatedArtifactFile(body.Path)
	if statusCode != 0 {
		writeError(w, statusCode, msg)
		return
	}
	defer f.Close()

	filename := strings.TrimSpace(body.FileName)
	if filename == "" {
		filename = filepath.Base(cleanPath)
	}
	res, err := rc.UploadShareArtifactDetailed(r.Context(), shareID, f, remote.UploadArtifactMeta{
		FileName:    filename,
		MimeType:    detectArtifactMimeType(cleanPath),
		ContentSize: info.Size(),
		Stage:       strings.TrimSpace(body.Stage),
		Note:        strings.TrimSpace(body.Note),
		RoundNumber: body.RoundNumber,
	})
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	payload := map[string]any{"ok": true, "artifact": res.Artifact}
	if strings.TrimSpace(res.MCPPrompt) != "" {
		payload["mcp_prompt"] = enrichShareMCPPrompt(res.MCPPrompt, rc.ServerURL, rc.APIKey, false)
	}
	writeJSON(w, http.StatusCreated, payload)
}

func (s *Server) handleRemoteShareLinkArtifactFromPath(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	var body struct {
		LinkID      string `json:"link_id"`
		Path        string `json:"path"`
		FileName    string `json:"filename"`
		Stage       string `json:"stage"`
		Note        string `json:"note"`
		RoundNumber int    `json:"round_number"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	linkID := strings.TrimSpace(body.LinkID)
	if linkID == "" {
		writeError(w, http.StatusBadRequest, "link_id is required")
		return
	}
	f, info, cleanPath, statusCode, msg := openValidatedArtifactFile(body.Path)
	if statusCode != 0 {
		writeError(w, statusCode, msg)
		return
	}
	defer f.Close()

	filename := strings.TrimSpace(body.FileName)
	if filename == "" {
		filename = filepath.Base(cleanPath)
	}
	art, err := rc.UploadShareLinkArtifact(r.Context(), linkID, f, remote.UploadArtifactMeta{
		FileName:    filename,
		MimeType:    detectArtifactMimeType(cleanPath),
		ContentSize: info.Size(),
		Stage:       strings.TrimSpace(body.Stage),
		Note:        strings.TrimSpace(body.Note),
		RoundNumber: body.RoundNumber,
	})
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "artifact": art})
}

func (s *Server) handleRemoteShareLinkArtifacts(w http.ResponseWriter, r *http.Request) {
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	s.handleArtifactUploadAndDelete(w, r, "link_id", rc.UploadShareLinkArtifact, rc.DeleteShareLinkArtifact)
}

func (s *Server) handleRemoteShareArtifactDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	q := r.URL.Query()
	shareID := strings.TrimSpace(q.Get("share_id"))
	artifactID := strings.TrimSpace(q.Get("artifact_id"))
	if shareID == "" || artifactID == "" {
		writeError(w, http.StatusBadRequest, "share_id and artifact_id are required")
		return
	}
	inline := q.Get("inline") == "1" || strings.EqualFold(strings.TrimSpace(q.Get("inline")), "true")
	stream, err := rc.DownloadShareArtifact(r.Context(), shareID, artifactID, inline)
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	defer stream.Body.Close()

	ct := strings.TrimSpace(stream.ContentType)
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", ct)
	if cd := strings.TrimSpace(stream.ContentDisposition); cd != "" {
		w.Header().Set("Content-Disposition", cd)
	}
	if stream.ContentLength >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(stream.ContentLength, 10))
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, stream.Body)
}

// =========================================================
// Auth, Hooks, Autostart & Notify Handlers
// =========================================================

func normalizeServerURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	invalidErr := errors.New(i18n.Pick("服务地址格式无效，请以 http:// 或 https:// 开头（例如 https://agentflow.example.com）", "Invalid server URL. Please start with http:// or https:// (e.g. https://agentflow.example.com)."))
	if strings.ContainsAny(trimmed, " \t\r\n") {
		return "", invalidErr
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", invalidErr
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if (scheme != "http" && scheme != "https") || strings.TrimSpace(u.Host) == "" {
		return "", invalidErr
	}
	return strings.TrimRight(trimmed, "/"), nil
}

func (s *Server) handleAuthLoginStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		ServerURL string `json:"server_url"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	existing, _ := config.LoadFrom(s.homeDir)
	prevServerURL := strings.TrimRight(strings.TrimSpace(existing.ServerURL), "/")
	serverURL := ""
	if strings.TrimSpace(body.ServerURL) != "" {
		normalized, err := normalizeServerURL(body.ServerURL)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		serverURL = normalized
	}
	if serverURL == "" {
		serverURL = prevServerURL
	}
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	if prevServerURL != "" && serverURL != prevServerURL {
		rawCfg, _ := config.LoadFileFrom(s.homeDir)
		existing.Language = rawCfg.Language
		existing.ServerURL = serverURL
		existing.APIKey = ""
		existing.Org = ""
		existing.Employee = model.Employee{}
		existing.InitialSyncAt = ""
		if err := config.Save(s.homeDir, existing); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.invalidateAuthCache()
		s.notifyStateChanged()
	}

	s.mu.Lock()
	if s.loginBusy {
		s.mu.Unlock()
		writeError(w, http.StatusConflict, i18n.Pick("已有授权登录正在进行中，请在浏览器完成授权", "A sign-in flow is already in progress. Please complete authorization in your browser."))
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	s.loginBusy = true
	s.loginSeq++
	mySeq := s.loginSeq
	s.loginCancel = cancel
	openBrowserFn := s.openBrowser
	s.mu.Unlock()

	go func() {
		defer func() {
			cancel()
			s.mu.Lock()
			if s.loginSeq == mySeq {
				s.loginBusy = false
				s.loginCancel = nil
			}
			s.mu.Unlock()
		}()

		res, err := authcli.Login(ctx, authcli.Options{
			ServerURL:   serverURL,
			ExistingCfg: existing,
			OpenBrowser: openBrowserFn,
			Out:         io.Discard,
		})
		if err != nil {
			if errors.Is(err, context.Canceled) {
				return
			}
			s.Broadcast("auth_login_done", map[string]any{
				"success": false,
				"error":   err.Error(),
			})
			return
		}
		if _, err := s.completeAuthConfig(res); err != nil {
			s.Broadcast("auth_login_done", map[string]any{
				"success": false,
				"error":   err.Error(),
			})
			return
		}
	}()

	writeJSON(w, http.StatusAccepted, map[string]any{
		"started":    true,
		"server_url": serverURL,
	})
}

func (s *Server) cancelPendingLogin() {
	s.mu.Lock()
	cancel := s.loginCancel
	s.loginCancel = nil
	s.loginBusy = false
	s.loginSeq++
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *Server) wasRecentlyAuthenticated(serverURL string, within time.Duration) bool {
	cfg, _ := config.LoadFrom(s.homeDir)
	if strings.TrimSpace(cfg.APIKey) == "" {
		return false
	}
	target := strings.TrimRight(strings.TrimSpace(serverURL), "/")
	cur := strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	if target != "" && cur != "" && target != cur {
		return false
	}
	s.mu.Lock()
	at := s.lastAuthSuccessAt
	lastURL := strings.TrimRight(strings.TrimSpace(s.lastAuthServerURL), "/")
	s.mu.Unlock()
	if at.IsZero() {
		return false
	}
	if target != "" && lastURL != "" && target != lastURL {
		return false
	}
	return s.now().Sub(at) <= within
}

func (s *Server) completeAuthConfig(res authcli.Result) ([]string, error) {
	s.cancelPendingLogin()
	rawCfg, _ := config.LoadFileFrom(s.homeDir)
	res.Config.Language = rawCfg.Language
	if err := config.Save(s.homeDir, res.Config); err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.lastAuthSuccessAt = s.now()
	s.lastAuthServerURL = strings.TrimRight(strings.TrimSpace(res.Config.ServerURL), "/")
	s.mu.Unlock()

	s.invalidateAuthCache()
	if pol, err := policy.LoadFrom(s.homeDir); err == nil {
		changed := false
		if !pol.OnboardingCompleted {
			pol.OnboardingCompleted = true
			changed = true
		}
		if !pol.InitialConnectDone {
			pol.InitialConnectDone = true
			changed = true
		}
		if changed {
			_ = policy.Save(s.homeDir, pol)
		}
		_, _ = installer.SyncInstalledMCP(s.mcpOptions(installer.AllTargets(), res.Config, pol))
	} else {
		_, _ = installer.SyncInstalledMCP(s.mcpOptions(installer.AllTargets(), res.Config, policy.Policy{}))
	}
	connectedAgents := s.autoConnectDetectedAgents()
	s.Broadcast("auth_login_done", map[string]any{
		"success":          true,
		"server_url":       res.Config.ServerURL,
		"org":              res.Config.Org,
		"enterprise_name":  res.EnterpriseName,
		"employee":         res.Config.Employee,
		"connected_agents": connectedAgents,
	})
	s.notifyStateChanged()
	s.bringMainWindowToFront("")
	if !s.skipPersist {
		s.triggerInitialSyncAsync(s.lifecycleContext())
	}
	return connectedAgents, nil
}

func (s *Server) redeemAuthCode(ctx context.Context, rawCode, rawServerURL string) (map[string]any, int, error) {
	code := strings.TrimSpace(rawCode)
	if code == "" {
		return nil, http.StatusBadRequest, errors.New(i18n.Pick("请输入网页授权码", "Please enter the web authorization code."))
	}
	existing, _ := config.LoadFrom(s.homeDir)
	rawCfg, _ := config.LoadFileFrom(s.homeDir)
	existing.Language = rawCfg.Language
	serverURL := strings.TrimRight(strings.TrimSpace(existing.ServerURL), "/")
	if strings.TrimSpace(rawServerURL) != "" {
		normalized, err := normalizeServerURL(rawServerURL)
		if err != nil {
			return nil, http.StatusBadRequest, err
		}
		serverURL = normalized
	}
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	res, err := authcli.ExchangeCode(ctx, serverURL, existing, code, nil)
	if err != nil {
		if errors.Is(err, authcli.ErrAuthCodeConsumed) && s.wasRecentlyAuthenticated(serverURL, 60*time.Second) {
			curCfg, _ := config.LoadFrom(s.homeDir)
			s.bringMainWindowToFront("")
			return map[string]any{
				"ok":                    true,
				"connected":             true,
				"already_authenticated": true,
				"server_url":            curCfg.ServerURL,
				"org":                   curCfg.Org,
				"employee":              curCfg.Employee,
			}, http.StatusOK, nil
		}
		status := http.StatusBadRequest
		if errors.Is(err, authcli.ErrAuthCodeConsumed) {
			status = http.StatusConflict
		}
		return nil, status, err
	}

	connectedAgents, saveErr := s.completeAuthConfig(res)
	if saveErr != nil {
		return nil, http.StatusInternalServerError, saveErr
	}
	return map[string]any{
		"ok":               true,
		"connected":        true,
		"server_url":       res.Config.ServerURL,
		"org":              res.Config.Org,
		"enterprise_name":  res.EnterpriseName,
		"employee":         res.Config.Employee,
		"connected_agents": connectedAgents,
	}, http.StatusOK, nil
}

func (s *Server) handleAuthExchange(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		ExchangeCode string `json:"exchange_code"`
		Code         string `json:"code"`
		ServerURL    string `json:"server_url"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	code := strings.TrimSpace(body.ExchangeCode)
	if code == "" {
		code = strings.TrimSpace(body.Code)
	}
	payload, status, err := s.redeemAuthCode(r.Context(), code, body.ServerURL)
	if err != nil {
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, status, payload)
}

func (s *Server) processDeepLink(ctx context.Context, rawURL string) (map[string]any, int, error) {
	trimmed := strings.TrimSpace(rawURL)
	u, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(strings.TrimSpace(u.Scheme), "agentflow") {
		return nil, http.StatusBadRequest, errors.New("invalid agentflow deep link")
	}
	q := u.Query()
	host := strings.ToLower(strings.TrimSpace(u.Host))
	path := strings.ToLower(strings.TrimSpace(u.Path))
	if exchangeCode := strings.TrimSpace(q.Get("exchange_code")); exchangeCode != "" || (host == "auth" && strings.HasPrefix(path, "/callback")) {
		payload, status, exErr := s.redeemAuthCode(ctx, exchangeCode, q.Get("server_url"))
		if exErr == nil && payload != nil {
			payload["action"] = "auth"
		}
		return payload, status, exErr
	}
	tab := strings.TrimSpace(q.Get("tab"))
	s.bringMainWindowToFront(tab)
	return map[string]any{
		"ok":     true,
		"action": "open",
		"tab":    tab,
	}, http.StatusOK, nil
}

func (s *Server) handleDeepLink(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	payload, status, err := s.processDeepLink(r.Context(), body.URL)
	if err != nil {
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, status, payload)
}

func (s *Server) handleAuthConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		ServerURL    *string        `json:"server_url"`
		ResetDefault bool           `json:"reset_default"`
		APIKey       *string        `json:"api_key"`
		Org          *string        `json:"org"`
		Employee     model.Employee `json:"employee"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	cfg, _ := config.LoadFrom(s.homeDir)
	rawCfg, _ := config.LoadFileFrom(s.homeDir)
	cfg.Language = rawCfg.Language
	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	prevServerURL := strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")

	if body.ResetDefault {
		cfg.ServerURL = config.DefaultServerURL
	} else if body.ServerURL != nil {
		rawURL := strings.TrimSpace(*body.ServerURL)
		if rawURL == "" {
			writeError(w, http.StatusBadRequest, i18n.Pick("请输入远端服务地址", "Please enter a remote server URL."))
			return
		}
		normalized, err := normalizeServerURL(rawURL)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		cfg.ServerURL = normalized
	}
	if cfg.ServerURL == "" {
		cfg.ServerURL = config.DefaultServerURL
	}

	serverChanged := prevServerURL != "" && cfg.ServerURL != prevServerURL
	hasNewKey := body.APIKey != nil && strings.TrimSpace(*body.APIKey) != ""
	if serverChanged && !hasNewKey {
		cfg.APIKey = ""
		cfg.Org = ""
		cfg.Employee = model.Employee{}
		cfg.InitialSyncAt = ""
	}

	if hasNewKey {
		cfg.APIKey = strings.TrimSpace(*body.APIKey)
	}
	if body.Org != nil {
		cfg.Org = strings.TrimSpace(*body.Org)
	}
	if strings.TrimSpace(body.Employee.ID) != "" {
		cfg.Employee.ID = strings.TrimSpace(body.Employee.ID)
	}
	if strings.TrimSpace(body.Employee.Name) != "" {
		cfg.Employee.Name = strings.TrimSpace(body.Employee.Name)
	}
	if strings.TrimSpace(body.Employee.Email) != "" {
		cfg.Employee.Email = strings.TrimSpace(body.Employee.Email)
	}
	if strings.TrimSpace(body.Employee.Department) != "" {
		cfg.Employee.Department = strings.TrimSpace(body.Employee.Department)
	}
	if err := config.Save(s.homeDir, cfg); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.invalidateAuthCache()
	if serverChanged {
		healAndSyncHooks(s.userHome, s.homeDir, false)
	}

	rc := remote.NewClient(cfg)
	rc.HTTPClient = &http.Client{Timeout: 5 * time.Second}
	health, healthErr := rc.GetHealth(r.Context())
	serverReachable := healthErr == nil && health != nil && strings.EqualFold(strings.TrimSpace(health.Status), "ok")
	serverVersion := ""
	if health != nil {
		serverVersion = strings.TrimSpace(health.Version)
	}
	healthErrStr := ""
	if healthErr != nil {
		healthErrStr = healthErr.Error()
	} else if !serverReachable {
		healthErrStr = i18n.Pick("服务端健康检查未就绪", "server health check not ready")
	}

	connected, _, authErrStr := s.checkRemoteAuthStatus(r.Context(), cfg, true)

	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"connected":        connected,
		"auth_error":       authErrStr,
		"server_changed":   serverChanged,
		"server_reachable": serverReachable,
		"server_version":   serverVersion,
		"health_error":     healthErrStr,
		"config":           cfg,
	})
}

func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	cfg, _ := config.LoadFrom(s.homeDir)
	rawCfg, _ := config.LoadFileFrom(s.homeDir)
	cfg.Language = rawCfg.Language
	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	if cfg.ServerURL == "" {
		cfg.ServerURL = config.DefaultServerURL
	}
	cfg.APIKey = ""
	cfg.Org = ""
	cfg.Employee = model.Employee{}
	cfg.InitialSyncAt = ""

	if err := config.Save(s.homeDir, cfg); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.invalidateAuthCache()
	healAndSyncHooks(s.userHome, s.homeDir, false)
	s.notifyStateChanged()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"connected":  false,
		"server_url": cfg.ServerURL,
	})
}

func resolveCLIBinaryPath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	base := strings.ToLower(filepath.Base(exe))
	if strings.Contains(base, "agent-flow-gui") {
		cliName := "agent-flow"
		if runtime.GOOS == "windows" {
			cliName = "agent-flow.exe"
		}
		sibling := filepath.Join(filepath.Dir(exe), cliName)
		if info, statErr := os.Stat(sibling); statErr == nil && !info.IsDir() {
			return sibling, nil
		}
	}
	return exe, nil
}

func isGoTestBinary(path string) bool {
	return strings.HasSuffix(path, ".test") || strings.Contains(filepath.Base(path), ".test")
}

func healAndSyncHooks(userHome, mrHome string, autoInstallIfNone bool) {
	cliBin, err := resolveCLIBinaryPath()
	if err != nil || strings.TrimSpace(cliBin) == "" || isGoTestBinary(cliBin) {
		return
	}
	healAndSyncHooksWithSource(userHome, mrHome, cliBin, autoInstallIfNone)
}

func healAndSyncHooksWithSource(userHome, mrHome, cliBin string, autoInstallIfNone bool) {
	if strings.TrimSpace(userHome) == "" || strings.TrimSpace(cliBin) == "" {
		return
	}
	if runtime.GOOS == "windows" || strings.HasSuffix(strings.ToLower(cliBin), ".exe") {
		_, _ = installer.EnsureStableGUIBinary(userHome, mrHome, cliBin)
	}
	stableBin, err := installer.EnsureStableBinary(userHome, mrHome, cliBin)
	if err != nil || strings.TrimSpace(stableBin) == "" {
		stableBin = cliBin
	}
	cleanStable := filepath.Clean(stableBin)

	pol, _ := policy.LoadFrom(mrHome)
	overrides := policyOverridesToInstaller(pol)
	enableDisc := shouldEnableSystemDiscovery(userHome)

	items, docErr := installer.Doctor(installer.Options{
		HomeDir:         userHome,
		Targets:         installer.AllTargets(),
		Overrides:       overrides,
		EnableDiscovery: enableDisc,
	})
	if docErr != nil {
		return
	}

	installedCount := 0
	var targetsToReinstall []installer.Target
	var detectedTargets []installer.Target
	for _, it := range items {
		if it.Detected {
			detectedTargets = append(detectedTargets, it.Target)
		}
		if !it.Installed {
			continue
		}
		installedCount++
		paths := installer.ExtractBinaryPathsFromDetail(it.Detail)
		needsHeal := len(paths) == 0
		for _, p := range paths {
			if equalFilePath(p, cleanStable) ||
				isManagedStableBinaryPath(p) ||
				installer.IsUnstableBinaryPath(p) ||
				installer.IsAppTranslocationOrBundlePath(p) {
				needsHeal = true
				break
			}
		}
		if needsHeal {
			targetsToReinstall = append(targetsToReinstall, it.Target)
		}
	}

	if len(targetsToReinstall) > 0 {
		_, _ = installer.Install(installer.Options{
			BinaryPath:      stableBin,
			HomeDir:         userHome,
			Targets:         targetsToReinstall,
			Overrides:       overrides,
			EnableDiscovery: enableDisc,
		})
		return
	}
	if installedCount == 0 && autoInstallIfNone && len(detectedTargets) > 0 {
		_, _ = installer.Install(installer.Options{
			BinaryPath:      stableBin,
			HomeDir:         userHome,
			Targets:         detectedTargets,
			Overrides:       overrides,
			EnableDiscovery: enableDisc,
		})
	}
}

func (s *Server) updateAgentDisabledState(targets []installer.Target, disabled bool) {
	if len(targets) == 0 {
		return
	}
	pol, err := policy.LoadFrom(s.homeDir)
	if err != nil {
		return
	}
	for _, t := range targets {
		policy.SetAgentDisabled(&pol, string(t), disabled)
	}
	_ = policy.Save(s.homeDir, pol)
}

func (s *Server) autoConnectDetectedAgents() []string {
	healAndSyncHooks(s.userHome, s.homeDir, false)

	pol, _ := policy.LoadFrom(s.homeDir)
	items, err := installer.Doctor(s.installerOptions(installer.AllTargets()))
	if err != nil {
		return nil
	}

	var connected []string
	var toInstall []installer.Target
	seen := make(map[installer.Target]bool)
	for _, it := range items {
		if pol.IsAgentDisabled(string(it.Target)) {
			continue
		}
		if it.Installed {
			connected = append(connected, string(it.Target))
			seen[it.Target] = true
			continue
		}
		if it.Detected {
			toInstall = append(toInstall, it.Target)
		}
	}

	if len(toInstall) > 0 {
		binPath, bErr := resolveCLIBinaryPath()
		if bErr == nil && strings.TrimSpace(binPath) != "" {
			if !isGoTestBinary(binPath) {
				if stable, sErr := installer.EnsureStableBinary(s.userHome, s.homeDir, binPath); sErr == nil && stable != "" {
					binPath = stable
				}
			}
			instOpts := s.installerOptions(toInstall)
			instOpts.BinaryPath = binPath
			instOpts.RequireDetected = true
			if results, iErr := installer.Install(instOpts); iErr == nil {
				for _, r := range results {
					if (r.Status == "installed" || r.Status == "already_installed") && !seen[r.Target] {
						connected = append(connected, string(r.Target))
						seen[r.Target] = true
					}
				}
			}
		}
	}
	return connected
}

func (s *Server) handleHooksInstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Targets []string `json:"targets"`
		Force   bool     `json:"force"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	rawTargets := "all"
	if len(body.Targets) > 0 {
		rawTargets = strings.Join(body.Targets, ",")
	}
	targets, err := installer.ParseTargets(rawTargets)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	binPath, err := resolveCLIBinaryPath()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !isGoTestBinary(binPath) {
		if stable, sErr := installer.EnsureStableBinary(s.userHome, s.homeDir, binPath); sErr == nil && stable != "" {
			binPath = stable
		}
	}
	opts := s.installerOptions(targets)
	opts.BinaryPath = binPath
	opts.RequireDetected = !body.Force
	results, err := installer.Install(opts)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, installer.ErrTargetNotDetected) || (len(results) > 0 && results[len(results)-1].Status == "not_detected") {
			status = http.StatusBadRequest
		}
		writeError(w, status, err.Error())
		return
	}
	s.updateAgentDisabledState(targets, false)
	healAndSyncHooks(s.userHome, s.homeDir, false)
	dtos := make([]hookResultDTO, len(results))
	for i, res := range results {
		dtos[i] = hookResultDTO{
			Target:     res.Target,
			ConfigPath: res.ConfigPath,
			Status:     res.Status,
			BackupPath: res.BackupPath,
			Message:    res.Message,
		}
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"results":      dtos,
		"hook_targets": s.doctorDTOs(),
	})
}

func (s *Server) handleHooksUninstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Targets []string `json:"targets"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	rawTargets := "all"
	if len(body.Targets) > 0 {
		rawTargets = strings.Join(body.Targets, ",")
	}
	targets, err := installer.ParseTargets(rawTargets)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	results, err := installer.Uninstall(s.installerOptions(targets))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.updateAgentDisabledState(targets, true)
	dtos := make([]hookResultDTO, len(results))
	for i, res := range results {
		dtos[i] = hookResultDTO{
			Target:     res.Target,
			ConfigPath: res.ConfigPath,
			Status:     res.Status,
			BackupPath: res.BackupPath,
			Message:    res.Message,
		}
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"results":      dtos,
		"hook_targets": s.doctorDTOs(),
	})
}

func (s *Server) handleMCPStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	cfg, _ := config.LoadFrom(s.homeDir)
	pol, _ := policy.LoadFrom(s.homeDir)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"endpoint":    installer.BuildMCPEndpoint(cfg.ServerURL),
		"has_token":   strings.TrimSpace(cfg.APIKey) != "",
		"mcp_targets": s.mcpStatusDTOs(cfg, pol),
	})
}

func (s *Server) handleMCPInstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Targets       []string `json:"targets"`
		Force         bool     `json:"force"`
		DismissPrompt bool     `json:"dismiss_prompt"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	if strings.TrimSpace(cfg.ServerURL) == "" || strings.TrimSpace(cfg.APIKey) == "" {
		writeError(w, http.StatusBadRequest, i18n.Pick("请先登录 AgentFlow 团队账号后再配置 MCP", "Please sign in to your AgentFlow account before configuring MCP."))
		return
	}

	pol, _ := policy.LoadFrom(s.homeDir)
	var targets []installer.Target
	if len(body.Targets) > 0 {
		parsed, err := installer.ParseTargets(strings.Join(body.Targets, ","))
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		targets = parsed
	} else if body.Force {
		targets = installer.AllTargets()
	} else {
		for _, item := range s.mcpStatusDTOs(cfg, pol) {
			if item.Detected && !pol.IsAgentDisabled(string(item.Target)) {
				targets = append(targets, item.Target)
			}
		}
	}

	results := []installer.MCPActionResult{}
	if len(targets) > 0 {
		opts := s.mcpOptions(targets, cfg, pol)
		opts.RequireDetected = !body.Force
		var err error
		results, err = installer.InstallMCP(opts)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, installer.ErrTargetNotDetected) || (len(results) > 0 && results[len(results)-1].Status == "not_detected") {
				status = http.StatusBadRequest
			}
			writeError(w, status, err.Error())
			return
		}
	}

	if body.DismissPrompt && !pol.MCPPromptDismissed {
		pol.MCPPromptDismissed = true
		_ = policy.Save(s.homeDir, pol)
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"results":     results,
		"mcp_targets": s.mcpStatusDTOs(cfg, pol),
	})
}

func (s *Server) handleMCPUninstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Targets []string `json:"targets"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	rawTargets := "all"
	if len(body.Targets) > 0 {
		rawTargets = strings.Join(body.Targets, ",")
	}
	targets, err := installer.ParseTargets(rawTargets)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	pol, _ := policy.LoadFrom(s.homeDir)
	results, err := installer.UninstallMCP(s.mcpOptions(targets, cfg, pol))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"results":     results,
		"mcp_targets": s.mcpStatusDTOs(cfg, pol),
	})
}

func (s *Server) handleMCPTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	cfg, _ := config.LoadFrom(s.homeDir)
	res := assistant.TestMCPConnection(r.Context(), assistant.BuildMCPConfig(cfg))
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         res.Connected,
		"connected":  res.Connected,
		"configured": res.Configured,
		"endpoint":   res.Endpoint,
		"tools":      res.Tools,
		"tool_count": res.ToolCount,
		"error":      res.Error,
	})
}

func (s *Server) handleAgentsDetect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Deep bool `json:"deep"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	opts := s.installerOptions(installer.AllTargets())
	var items []installer.DoctorItem
	var err error
	if body.Deep {
		scanCtx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		var discovered map[installer.Target]installer.TargetOverride
		items, discovered, err = installer.DeepScanTargets(scanCtx, opts)
		cancel()
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if len(discovered) > 0 {
			pol, _ := policy.LoadFrom(s.homeDir)
			changed := false
			for t, ov := range discovered {
				key := strings.ToLower(strings.TrimSpace(string(t)))
				if existing, has := pol.AgentOverrides[key]; has && !existing.AutoScan && (existing.AppPath != "" || existing.ConfigPath != "") {
					continue
				}
				policy.UpsertAgentOverride(&pol, key, policy.AgentOverride{
					AppPath:    ov.AppPath,
					ConfigPath: ov.ConfigPath,
					AutoScan:   true,
				})
				changed = true
			}
			if changed {
				_ = policy.Save(s.homeDir, pol)
				healAndSyncHooks(s.userHome, s.homeDir, false)
			}
		}
	} else {
		items, err = installer.Doctor(opts)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
	}

	dtos := doctorItemsToDTOs(items)
	detectedCount := 0
	for _, it := range dtos {
		if it.Detected {
			detectedCount++
		}
	}
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"deep":           body.Deep,
		"detected_count": detectedCount,
		"hook_targets":   dtos,
	})
}

func (s *Server) handleAgentsConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Target     string `json:"target"`
		AppPath    string `json:"app_path"`
		ConfigPath string `json:"config_path"`
		Reset      bool   `json:"reset"`
		Connect    bool   `json:"connect"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	targets, err := installer.ParseTargets(body.Target)
	if err != nil || len(targets) != 1 || strings.EqualFold(strings.TrimSpace(body.Target), "all") {
		writeError(w, http.StatusBadRequest, i18n.Pick("请指定单个有效的 AI 工具 target", "Please specify a single valid AI tool target."))
		return
	}
	target := targets[0]

	pol, err := policy.LoadFrom(s.homeDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	if body.Reset {
		policy.RemoveAgentOverride(&pol, string(target))
	} else {
		resolved, resErr := installer.ResolveTargetOverride(target, s.userHome, body.AppPath, body.ConfigPath)
		if resErr != nil {
			writeError(w, http.StatusBadRequest, resErr.Error())
			return
		}
		policy.UpsertAgentOverride(&pol, string(target), policy.AgentOverride{
			AppPath:    resolved.AppPath,
			ConfigPath: resolved.ConfigPath,
			AutoScan:   false,
		})
		if body.Connect {
			policy.SetAgentDisabled(&pol, string(target), false)
		}
	}

	if err := policy.Save(s.homeDir, pol); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	if body.Connect && !body.Reset {
		binPath, bErr := resolveCLIBinaryPath()
		if bErr != nil {
			writeError(w, http.StatusInternalServerError, bErr.Error())
			return
		}
		if !isGoTestBinary(binPath) {
			if stable, sErr := installer.EnsureStableBinary(s.userHome, s.homeDir, binPath); sErr == nil && stable != "" {
				binPath = stable
			}
		}
		instOpts := s.installerOptions([]installer.Target{target})
		instOpts.BinaryPath = binPath
		instOpts.RequireDetected = true
		if _, instErr := installer.Install(instOpts); instErr != nil {
			writeError(w, http.StatusBadRequest, instErr.Error())
			return
		}
		healAndSyncHooks(s.userHome, s.homeDir, false)
	}

	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"hook_targets": s.doctorDTOs(),
		"policy":       pol,
	})
}

func (s *Server) handleAgentsPickPath(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Kind  string `json:"kind"`
		Title string `json:"title"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()

	selected, cancelled, err := pickLocalPath(ctx, body.Kind, body.Title)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"cancelled": cancelled,
		"path":      selected,
	})
}

func (s *Server) handleAutoStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Enabled *bool `json:"enabled"`
		Enable  *bool `json:"enable"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	enable := false
	if body.Enabled != nil {
		enable = *body.Enabled
	} else if body.Enable != nil {
		enable = *body.Enable
	} else {
		writeError(w, http.StatusBadRequest, "enabled is required")
		return
	}

	launchCmd, launchArgs := s.resolveAutoStartCommand()
	if err := autostart.SetEnabled(s.userHome, launchCmd, launchArgs, enable); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if pol, err := policy.LoadFrom(s.homeDir); err == nil {
		pol.AutoStart = enable
		pol.AutoStartConfigured = true
		_ = policy.Save(s.homeDir, pol)
	}
	actual := autostart.IsEnabled(s.userHome)
	s.notifyStateChanged()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"autostart": actual,
	})
}

func (s *Server) ensureDefaultAutoStart() {
	pol, err := policy.LoadFrom(s.homeDir)
	if err != nil || pol.AutoStartConfigured {
		return
	}
	if !autostart.IsEnabled(s.userHome) {
		launchCmd, launchArgs := s.resolveAutoStartCommand()
		if err := autostart.SetEnabled(s.userHome, launchCmd, launchArgs, true); err != nil {
			return
		}
	}
	pol.AutoStart = autostart.IsEnabled(s.userHome)
	pol.AutoStartConfigured = true
	_ = policy.Save(s.homeDir, pol)
}

func (s *Server) resolveAutoStartCommand() (string, []string) {
	if s.autoStartCommand != "" {
		return s.autoStartCommand, s.autoStartArgs
	}
	exe, err := os.Executable()
	if err != nil {
		return "agent-flow", []string{"gui"}
	}
	if runtime.GOOS == "darwin" {
		appBin := filepath.Join(filepath.Dir(exe), "AgentFlow")
		if strings.Contains(exe, "/AppTranslocation/") || strings.Contains(appBin, "/AppTranslocation/") {
			for _, candidate := range []string{
				"/Applications/AgentFlow.app/Contents/MacOS/AgentFlow",
				filepath.Join(s.userHome, "Applications", "AgentFlow.app", "Contents", "MacOS", "AgentFlow"),
			} {
				if fileExists(candidate) {
					return candidate, []string{"--silent"}
				}
			}
			return installer.StableBinaryPath(s.userHome, s.homeDir), []string{"gui", "--silent"}
		}
		// If running inside AgentFlow.app/Contents/MacOS/, launch the app bundle binary.
		if info, statErr := os.Stat(appBin); statErr == nil && !info.IsDir() {
			return appBin, []string{"--silent"}
		}
		if appPath := "/Applications/AgentFlow.app/Contents/MacOS/AgentFlow"; fileExists(appPath) {
			return appPath, []string{"--silent"}
		}
	}
	if runtime.GOOS == "windows" {
		if !isGoTestBinary(exe) {
			if stableGUI, stageErr := installer.EnsureStableGUIBinary(s.userHome, s.homeDir, exe); stageErr == nil && strings.TrimSpace(stableGUI) != "" {
				return stableGUI, []string{"--silent"}
			}
		}
		return exe, []string{"--silent"}
	}
	base := strings.ToLower(filepath.Base(exe))
	if strings.Contains(base, "agent-flow-gui") || strings.Contains(base, "agentflow-windows") {
		return exe, []string{"--silent"}
	}
	return exe, []string{"gui"}
}

func fileExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func isWindowsPathLike(p string) bool {
	return (len(p) >= 2 && ((p[0] >= 'a' && p[0] <= 'z') || (p[0] >= 'A' && p[0] <= 'Z')) && p[1] == ':') ||
		strings.HasPrefix(p, `\\`) ||
		strings.HasPrefix(p, `//`)
}

func equalFilePath(a, b string) bool {
	na := filepath.ToSlash(filepath.Clean(strings.ReplaceAll(strings.TrimSpace(a), `\`, `/`)))
	nb := filepath.ToSlash(filepath.Clean(strings.ReplaceAll(strings.TrimSpace(b), `\`, `/`)))
	if runtime.GOOS == "windows" || isWindowsPathLike(na) || isWindowsPathLike(nb) {
		return strings.EqualFold(na, nb)
	}
	return na == nb
}

func isManagedStableBinaryPath(p string) bool {
	norm := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(p), `\`, `/`))
	return strings.HasSuffix(norm, "/.model-reporter/bin/agent-flow.exe") ||
		strings.HasSuffix(norm, "/.model-reporter/bin/agent-flow") ||
		strings.HasSuffix(norm, "/.local/bin/agent-flow") ||
		strings.HasSuffix(norm, "/.model-reporter/bin/agent-reporter.exe") ||
		strings.HasSuffix(norm, "/.model-reporter/bin/agent-reporter") ||
		strings.HasSuffix(norm, "/.local/bin/agent-reporter")
}

func (s *Server) handleQuit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	if s.onQuit != nil {
		onQuit := s.onQuit
		go func() {
			time.Sleep(50 * time.Millisecond)
			onQuit()
		}()
	}
}

func (s *Server) handlePendingDismiss(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		SessionKey string `json:"session_key"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	s.Broadcast("consent_dismissed", map[string]any{
		"session_key": strings.TrimSpace(body.SessionKey),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) bringMainWindowToFront(tab string) {
	cleanTab := strings.TrimPrefix(strings.TrimSpace(tab), "#")
	s.Broadcast("open_window", map[string]any{
		"tab": cleanTab,
	})
	s.mu.Lock()
	t := s.tray
	s.mu.Unlock()
	if t != nil {
		go func() {
			_ = t.OpenAppWindow(s.AppURL(cleanTab), 1120, 760, false)
		}()
	}
}

func (s *Server) handleWindowOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Tab string `json:"tab"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	s.bringMainWindowToFront(body.Tab)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleNotifyConsent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		SessionKey  string `json:"session_key"`
		Title       string `json:"title"`
		ProjectPath string `json:"project_path"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(body.SessionKey) == "" {
		writeError(w, http.StatusBadRequest, "session_key is required")
		return
	}

	s.triggerLocalConsent(body.SessionKey, body.Title, body.ProjectPath)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) triggerLocalConsent(sessionKey, title, projectPath string) {
	s.Broadcast("consent_requested", map[string]any{
		"session_key":  sessionKey,
		"title":        title,
		"project_path": projectPath,
	})
	s.notifyStateChanged()

	s.mu.Lock()
	t := s.tray
	s.mu.Unlock()
	if t != nil {
		go t.PopupConsent(sessionKey, title, projectPath)
	}
}

func (s *Server) notifyStateChanged() {
	s.SyncTrayState()
	s.Broadcast("state_changed", map[string]any{"ts": s.now().UTC().Format(time.RFC3339)})
}

// RunDesktopOptions configures the desktop GUI daemon and optional system tray controller.
type RunDesktopOptions struct {
	HomeDir         string
	UserHome        string
	Port            int
	Headless        bool
	Silent          bool
	Open            bool
	Tab             string
	Version         string
	InitialDeepLink string
	OpenBrowser     func(string) error
	Out             io.Writer
	Language        string
}

// RunDesktop initializes frontend policy, starts the local HTTP/SSE server, and runs
// either the native system tray loop or headless daemon until ctx/signal termination.
func RunDesktop(ctx context.Context, opts RunDesktopOptions) error {
	sigCtx, stopSignals := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	userHome := strings.TrimSpace(opts.UserHome)
	if userHome == "" {
		userHome, _ = os.UserHomeDir()
	}
	desiredVersion := strings.TrimSpace(opts.Version)
	if desiredVersion == "" {
		desiredVersion = AppVersion
	}

	// Single-instance check: if a live GUI daemon of the same version is already serving on loopback, reuse it.
	// If an older/mismatched version is running, ask it to quit cleanly before starting the new version.
	if existing, err := LoadGUIConfig(opts.HomeDir); err == nil && existing.URL != "" && existing.Token != "" {
		if alive, runningVer := probeLocalDaemon(existing.URL, existing.Token); alive {
			if desiredVersion == "" || runningVer == desiredVersion {
				if strings.TrimSpace(opts.InitialDeepLink) != "" {
					if requestLocalDaemonDeepLink(existing.URL, existing.Token, opts.InitialDeepLink) {
						return nil
					}
				}
				if opts.Open || !opts.Silent {
					if !requestLocalDaemonOpenWindow(existing.URL, existing.Token, opts.Tab) {
						ctrl := tray.New(existing.URL, existing.Token, tray.Callbacks{})
						targetURL := existing.URL + "/?token=" + url.QueryEscape(existing.Token)
						if t := strings.TrimPrefix(strings.TrimSpace(opts.Tab), "#"); t != "" {
							targetURL += "#" + t
						}
						_ = ctrl.OpenAppWindow(targetURL, 1120, 760, false)
					}
				}
				return nil
			}
			_ = requestLocalDaemonQuit(existing.URL, existing.Token)
			deadline := time.Now().Add(2500 * time.Millisecond)
			for time.Now().Before(deadline) {
				if stillAlive, _ := probeLocalDaemon(existing.URL, existing.Token); !stillAlive {
					break
				}
				time.Sleep(100 * time.Millisecond)
			}
		}
	}

	if _, err := policy.EnsureFrontendInitialized(opts.HomeDir); err != nil {
		return err
	}
	_, _ = policy.SanitizeAndSave(opts.HomeDir)
	healAndSyncHooks(userHome, opts.HomeDir, false)

	addr := fmt.Sprintf("127.0.0.1:%d", opts.Port)
	runCtx, cancelRun := context.WithCancel(sigCtx)
	defer cancelRun()

	srv, err := NewServer(Options{
		HomeDir:     opts.HomeDir,
		UserHome:    userHome,
		Addr:        addr,
		Version:     desiredVersion,
		OpenBrowser: opts.OpenBrowser,
		OnQuit:      cancelRun,
		Language:    opts.Language,
	})
	if err != nil {
		return err
	}

	if exe, exeErr := os.Executable(); exeErr == nil && !isGoTestBinary(exe) {
		srv.ensureDefaultAutoStart()
		launchCmd, _ := srv.resolveAutoStartCommand()
		_ = registerDeepLinkProtocol(launchCmd)
	}

	if err := srv.Start(runCtx); err != nil {
		return err
	}
	if strings.TrimSpace(opts.InitialDeepLink) != "" {
		dlURL := strings.TrimSpace(opts.InitialDeepLink)
		go func() {
			_, _, _ = srv.processDeepLink(runCtx, dlURL)
		}()
	}

	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "AgentFlow GUI listening at %s\n", srv.AppURL(opts.Tab))
	}

	if opts.Headless {
		if opts.Open {
			target := srv.AppURL(opts.Tab)
			if opts.OpenBrowser != nil {
				_ = opts.OpenBrowser(target)
			} else {
				_ = tray.New(srv.URL(), srv.Token(), tray.Callbacks{}).OpenAppWindow(target, 1120, 760, false)
			}
		}
		<-runCtx.Done()
		shutCtx, cancelShut := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancelShut()
		return srv.Shutdown(shutCtx)
	}

	var ctrl tray.Controller
	ctrl = tray.New(srv.URL(), srv.Token(), tray.Callbacks{
		OnOpenMain: func(tab string) {
			srv.Broadcast("open_window", map[string]any{"tab": tab})
			_ = ctrl.OpenAppWindow(srv.AppURL(tab), 1120, 760, false)
		},
		OnOpenConsent: func(sessionKey string) {
			_ = ctrl.OpenAppWindow(srv.ConsentURL(sessionKey), 380, 244, true)
		},
		OnSetUploadMode: func(mode string) {
			pol, pErr := policy.LoadFrom(opts.HomeDir)
			if pErr != nil {
				return
			}
			switch policy.UploadMode(mode) {
			case policy.ModeAsk, policy.ModeAuto, policy.ModeManual:
				pol.FrontendEnabled = true
				pol.UploadMode = policy.UploadMode(mode)
				_ = policy.Save(opts.HomeDir, pol)
				srv.notifyStateChanged()
			}
		},
		OnTogglePause: func() {
			pol, pErr := policy.LoadFrom(opts.HomeDir)
			if pErr != nil {
				return
			}
			now := time.Now().UTC()
			if policy.IsPaused(pol, now) {
				pol.PausedUntil = ""
			} else {
				pol.FrontendEnabled = true
				pol.PausedUntil = now.Add(60 * time.Minute).Format(time.RFC3339)
			}
			_ = policy.Save(opts.HomeDir, pol)
			srv.notifyStateChanged()
		},
		OnToggleAutoStart: func() {
			next := !autostart.IsEnabled(userHome)
			cmd, args := srv.resolveAutoStartCommand()
			if err := autostart.SetEnabled(userHome, cmd, args, next); err == nil {
				if pol, pErr := policy.LoadFrom(opts.HomeDir); pErr == nil {
					pol.AutoStart = next
					pol.AutoStartConfigured = true
					_ = policy.Save(opts.HomeDir, pol)
				}
				srv.notifyStateChanged()
			}
		},
		OnQuit: func() {
			cancelRun()
		},
	})

	srv.SetTray(ctrl)
	srv.SyncTrayState()

	shouldOpen := opts.Open || (!opts.Silent && !opts.Headless)
	if !shouldOpen && opts.Silent && !opts.Headless {
		cfg, _ := config.LoadFrom(opts.HomeDir)
		connected, _, _ := srv.checkRemoteAuthStatus(runCtx, cfg, false)
		installedCount := 0
		for _, h := range srv.doctorDTOs() {
			if h.Installed {
				installedCount++
			}
		}
		if !connected || installedCount == 0 {
			shouldOpen = true
		}
	}

	if shouldOpen {
		go func() {
			_ = ctrl.OpenAppWindow(srv.AppURL(opts.Tab), 1120, 760, false)
		}()
	}

	runErr := ctrl.Run(runCtx)
	cancelRun()
	shutCtx, cancelShut := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutCtx)
	return runErr
}

func probeLocalDaemon(baseURL, token string) (bool, string) {
	base := strings.TrimRight(baseURL, "/")
	for _, path := range []string{"/api/local/ping", "/api/local/status"} {
		req, err := http.NewRequest(http.MethodGet, base+path, nil)
		if err != nil {
			return false, ""
		}
		req.Header.Set("X-Local-Token", token)
		client := &http.Client{Timeout: 350 * time.Millisecond}
		resp, err := client.Do(req)
		if err != nil {
			return false, ""
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var payload struct {
				Version string `json:"version"`
			}
			_ = json.Unmarshal(raw, &payload)
			return true, strings.TrimSpace(payload.Version)
		}
		if resp.StatusCode != http.StatusNotFound {
			return false, ""
		}
	}
	return false, ""
}

// ForwardDeepLink forwards an agentflow:// deep link URL to an already-running local GUI daemon.
func ForwardDeepLink(homeDir, rawURL string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return false
	}
	existing, err := LoadGUIConfig(homeDir)
	if err != nil || strings.TrimSpace(existing.URL) == "" || strings.TrimSpace(existing.Token) == "" {
		return false
	}
	if alive, _ := probeLocalDaemon(existing.URL, existing.Token); !alive {
		return false
	}
	return requestLocalDaemonDeepLink(existing.URL, existing.Token, trimmed)
}

func postLocalDaemonJSON(baseURL, token, path string, body map[string]string, timeout time.Duration) bool {
	base := strings.TrimRight(baseURL, "/")
	payload, err := json.Marshal(body)
	if err != nil {
		return false
	}
	req, err := http.NewRequest(http.MethodPost, base+path, strings.NewReader(string(payload)))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Local-Token", token)
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

func requestLocalDaemonDeepLink(baseURL, token, rawURL string) bool {
	return postLocalDaemonJSON(baseURL, token, "/api/local/deeplink", map[string]string{"url": strings.TrimSpace(rawURL)}, 5*time.Second)
}

func requestLocalDaemonOpenWindow(baseURL, token, tab string) bool {
	return postLocalDaemonJSON(baseURL, token, "/api/local/window/open", map[string]string{"tab": strings.TrimSpace(tab)}, time.Second)
}

func requestLocalDaemonQuit(baseURL, token string) error {
	base := strings.TrimRight(baseURL, "/")
	req, err := http.NewRequest(http.MethodPost, base+"/api/local/quit", strings.NewReader(`{}`))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Local-Token", token)
	client := &http.Client{Timeout: 500 * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	return nil
}

func isLocalDaemonAlive(baseURL, token string) bool {
	alive, _ := probeLocalDaemon(baseURL, token)
	return alive
}

const maxHookStdinLimit = 16 << 20

// CLIDeps provides shared dependencies for executing CLI subcommands from both
// `agent-flow` and standalone `agent-flow-gui`.
type CLIDeps struct {
	HomeDir       string
	UserHome      string
	SpawnFlush    func(binaryPath string) error
	NotifyConsent func(homeDir, sessionKey, title, projectPath string) error
	Now           func() time.Time
	PostInstall   func(cfg config.Config, targets []installer.Target, days int)
}

func resolveCLIUserHome(override string) (string, error) {
	if strings.TrimSpace(override) != "" {
		return override, nil
	}
	return os.UserHomeDir()
}

// ExecuteHookCommand runs the `hook` subcommand with fast non-blocking stdout contract.
func ExecuteHookCommand(args []string, stdin io.Reader, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("hook", flag.ContinueOnError)
	fs.SetOutput(stderr)
	agentFlag := fs.String("agent", "", "agent type (claude-code|codex|antigravity|workbuddy|cursor)")
	eventFlag := fs.String("event", "", "hook event name")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(stdout, "{}")
		return 0
	}

	agent := model.AgentType(strings.TrimSpace(*agentFlag))
	rawEvent := strings.TrimSpace(*eventFlag)
	fallbackStdout := parser.StdoutFor(agent, rawEvent)

	// Skip internal assistant invocations so local AI helper runs never trigger hooks or consent popups.
	if strings.TrimSpace(os.Getenv("AGENT_FLOW_INTERNAL")) == "1" {
		fmt.Fprintln(stdout, fallbackStdout)
		return 0
	}

	stdinBytes, err := io.ReadAll(io.LimitReader(stdin, maxHookStdinLimit))
	if err != nil {
		fmt.Fprintln(stdout, fallbackStdout)
		return 0
	}

	cfg, _ := config.LoadFrom(deps.HomeDir)
	pol, _ := policy.LoadFrom(deps.HomeDir)
	stStore, _ := state.NewStore(deps.HomeDir)

	res, parseErr := parser.Parse(parser.Options{
		Agent:          agent,
		RawEvent:       rawEvent,
		Stdin:          stdinBytes,
		Config:         cfg,
		StateStore:     stStore,
		Now:            deps.Now,
		UserHome:       deps.UserHome,
		AgentConfigDir: customAgentConfigDirFromPolicy(pol, agent),
	})

	outJSON := res.StdoutJSON
	if outJSON == "" {
		outJSON = fallbackStdout
	}

	if parseErr == nil && res.Emit && res.Event != nil {
		if cfg.Org != "" {
			res.Event.OrgSlug = cfg.Org
			res.Event.Employee.Org = cfg.Org
		}

		if len(pol.CustomRedactTerms) > 0 {
			res.Event.Prompt = redact.TextWithTerms(res.Event.Prompt, pol.CustomRedactTerms)
			res.Event.ResponseSummary = redact.TextWithTerms(res.Event.ResponseSummary, pol.CustomRedactTerms)
			res.Event.WorkSummary = model.BuildWorkSummary(res.Event.HookEvent, res.Event.Prompt, res.Event.ResponseSummary, res.Event.ToolsUsed)
		}

		nowFn := deps.Now
		if nowFn == nil {
			nowFn = func() time.Time { return time.Now().UTC() }
		}
		now := nowFn().UTC()

		var parentID string
		if res.Event.RawMeta != nil {
			for _, k := range []string{"parent_conversation_id", "parent_thread_id"} {
				if v, ok := res.Event.RawMeta[k].(string); ok && strings.TrimSpace(v) != "" {
					parentID = strings.TrimSpace(v)
					break
				}
			}
		}

		enqueuedAllowed := false
		switch policy.EvaluateHookWithParent(pol, res.Event.AgentType, res.Event.SessionID, parentID, res.Event.Project.WorkspacePath, res.Event.Project.Key, now) {
		case policy.ActionDeny:
			// Explicitly ignored, paused, manual-only, or deleted remotely: skip upload fast.
		case policy.ActionHoldPending:
			if ps, shouldPrompt, stageErr := policy.StagePendingEvent(deps.HomeDir, *res.Event, now); stageErr == nil && shouldPrompt {
				_ = policy.MarkPendingPrompted(deps.HomeDir, ps.SessionKey, now)
				notifyFn := deps.NotifyConsent
				if notifyFn == nil {
					notifyFn = NotifyHookConsent
				}
				_ = notifyFn(deps.HomeDir, ps.SessionKey, ps.Title, ps.WorkspacePath)
			}
		case policy.ActionAllow:
			if q, qErr := queue.New(deps.HomeDir); qErr == nil {
				if _, enqErr := q.Enqueue(*res.Event); enqErr == nil {
					enqueuedAllowed = true
					if deps.SpawnFlush != nil {
						_ = deps.SpawnFlush("")
					}
				}
			}
		}
		stKey := strings.TrimSpace(res.StateKey)
		if stKey == "" {
			stKey = parser.StateKey(res.Event.SessionID, "")
		}
		recordHookSyncedTurns(stStore, res.Event.AgentType, stKey, enqueuedAllowed)
	}

	fmt.Fprintln(stdout, outJSON)
	return 0
}

func recordHookSyncedTurns(stStore *state.Store, agent model.AgentType, stateKey string, enqueued bool) {
	if stStore == nil || strings.TrimSpace(stateKey) == "" {
		return
	}
	st, err := stStore.Load(agent, stateKey)
	if err != nil {
		return
	}
	if enqueued {
		synced := st.TurnCount
		if synced < 1 {
			synced = 1
		}
		st.SetSyncedTurns(synced)
		_ = stStore.Save(agent, stateKey, st)
		return
	}
	if st.SyncedTurns == nil {
		st.SetSyncedTurns(0)
		_ = stStore.Save(agent, stateKey, st)
	}
}

// ExecuteFlushCommand runs the `flush` subcommand.
func ExecuteFlushCommand(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("flush", flag.ContinueOnError)
	fs.SetOutput(stderr)
	_ = fs.Bool("once", true, "flush queued events once and exit")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	cfg, err := config.LoadFrom(deps.HomeDir)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("加载配置失败: %v\n", "load config failed: %v\n"), err)
		return 1
	}
	q, err := queue.New(deps.HomeDir)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("打开队列失败: %v\n", "open queue failed: %v\n"), err)
		return 1
	}

	client := uploader.NewClient(cfg)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	res, err := uploader.FlushQueue(ctx, q, client)
	if err != nil {
		if errors.Is(err, uploader.ErrNoServerURL) {
			fmt.Fprintf(stderr, i18n.Pick("跳过上报: %v（请先运行 'agent-flow init --server <url>'）\n", "flush skipped: %v (run 'agent-flow init --server <url>' first)\n"), err)
			return 1
		}
		fmt.Fprintf(stderr, i18n.Pick("队列上报失败 (sent=%d, remaining=%d): %v\n", "flush error (sent=%d, remaining=%d): %v\n"), res.Sent, res.Remaining, err)
		return 1
	}

	if res.LockedByOther {
		fmt.Fprintln(stdout, i18n.Pick("已有上报进程正在运行", "flush already in progress"))
		return 0
	}
	fmt.Fprintf(stdout, i18n.Pick("已上报 %d 条事件，剩余 %d 条\n", "flushed %d event(s), %d remaining\n"), res.Sent, res.Remaining)
	return 0
}

// ExecutePromptSessionCommand runs the `prompt-session` subcommand.
func ExecutePromptSessionCommand(args []string, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("prompt-session", flag.ContinueOnError)
	fs.SetOutput(stderr)
	sessionKey := fs.String("session-key", "", "pending session key (<agent>:<session_id>)")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	if strings.TrimSpace(*sessionKey) == "" {
		fmt.Fprintln(stderr, i18n.Pick("错误: 必须提供 --session-key", "error: --session-key is required"))
		return 1
	}
	if err := RunPromptSession(context.Background(), deps.HomeDir, *sessionKey); err != nil {
		fmt.Fprintf(stderr, i18n.Pick("会话确认弹窗失败: %v\n", "prompt-session failed: %v\n"), err)
		return 1
	}
	return 0
}

// ExecuteInstallCommand runs the `install` subcommand.
func ExecuteInstallCommand(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	binaryFlag := fs.String("binary", "", "path to agent-flow binary")
	dryRun := fs.Bool("dry-run", false, "preview changes without writing files")
	noSync := fs.Bool("no-sync", false, "skip automatic initial sync of recent sessions")
	daysFlag := fs.Int("days", syncer.DefaultDays, "lookback days for automatic initial sync")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("无效的工具目标: %v\n", "invalid targets: %v\n"), err)
		return 1
	}
	binPath := strings.TrimSpace(*binaryFlag)
	if binPath == "" {
		binPath, err = os.Executable()
		if err != nil {
			fmt.Fprintf(stderr, i18n.Pick("解析可执行文件路径失败: %v\n", "resolve executable path failed: %v\n"), err)
			return 1
		}
	}

	homeDir, err := resolveCLIUserHome(deps.UserHome)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("解析用户主目录失败: %v\n", "resolve home dir failed: %v\n"), err)
		return 1
	}

	if strings.TrimSpace(*binaryFlag) == "" && !*dryRun && !isGoTestBinary(binPath) {
		if stable, sErr := installer.EnsureStableBinary(homeDir, deps.HomeDir, binPath); sErr == nil && stable != "" {
			binPath = stable
		}
	}

	pol, _ := policy.LoadFrom(deps.HomeDir)
	results, err := installer.Install(installer.Options{
		BinaryPath:      binPath,
		HomeDir:         homeDir,
		Targets:         targets,
		DryRun:          *dryRun,
		Overrides:       policyOverridesToInstaller(pol),
		EnableDiscovery: shouldEnableSystemDiscovery(homeDir),
	})
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("安装 hooks 失败: %v\n", "install failed: %v\n"), err)
		return 1
	}
	for _, r := range results {
		fmt.Fprintf(stdout, "[%s] %s (%s) %s\n", r.Status, r.Target, r.ConfigPath, r.Message)
	}
	if !*dryRun && !*noSync && deps.PostInstall != nil {
		cfg, cfgErr := config.LoadFrom(deps.HomeDir)
		if cfgErr == nil && cfg.APIKey != "" && cfg.InitialSyncAt == "" {
			deps.PostInstall(cfg, targets, *daysFlag)
		}
	}
	return 0
}

// ExecuteUninstallCommand runs the `uninstall` subcommand.
func ExecuteUninstallCommand(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	dryRun := fs.Bool("dry-run", false, "preview changes without writing files")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("无效的工具目标: %v\n", "invalid targets: %v\n"), err)
		return 1
	}
	homeDir, err := resolveCLIUserHome(deps.UserHome)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("解析用户主目录失败: %v\n", "resolve home dir failed: %v\n"), err)
		return 1
	}

	pol, _ := policy.LoadFrom(deps.HomeDir)
	results, err := installer.Uninstall(installer.Options{
		HomeDir:         homeDir,
		Targets:         targets,
		DryRun:          *dryRun,
		Overrides:       policyOverridesToInstaller(pol),
		EnableDiscovery: shouldEnableSystemDiscovery(homeDir),
	})
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("卸载 hooks 失败: %v\n", "uninstall failed: %v\n"), err)
		return 1
	}
	for _, r := range results {
		fmt.Fprintf(stdout, "[%s] %s (%s) %s\n", r.Status, r.Target, r.ConfigPath, r.Message)
	}
	return 0
}

// ExecuteDoctorCommand runs the `doctor` subcommand.
func ExecuteDoctorCommand(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("无效的工具目标: %v\n", "invalid targets: %v\n"), err)
		return 1
	}
	homeDir, err := resolveCLIUserHome(deps.UserHome)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("解析用户主目录失败: %v\n", "resolve home dir failed: %v\n"), err)
		return 1
	}

	cfg, cfgErr := config.LoadFrom(deps.HomeDir)
	cfgPath, _ := config.ConfigPath(deps.HomeDir)
	if cfgErr != nil {
		fmt.Fprintf(stdout, "config: ERROR (%s: %v)\n", cfgPath, cfgErr)
	} else if cfg.ServerURL == "" {
		fmt.Fprintf(stdout, "config: NOT CONFIGURED (%s)\n", cfgPath)
	} else if cfg.Org != "" {
		fmt.Fprintf(stdout, "config: OK (%s, server=%s, org=%s, employee=%s)\n", cfgPath, cfg.ServerURL, cfg.Org, cfg.Employee.ID)
	} else {
		fmt.Fprintf(stdout, "config: OK (%s, server=%s, employee=%s)\n", cfgPath, cfg.ServerURL, cfg.Employee.ID)
	}

	if q, qErr := queue.New(deps.HomeDir); qErr == nil {
		cnt, _ := q.Count()
		fmt.Fprintf(stdout, "queue: %d pending event(s) (%s)\n", cnt, q.Dir())
	}

	pol, _ := policy.LoadFrom(deps.HomeDir)
	items, err := installer.Doctor(installer.Options{
		HomeDir:         homeDir,
		Targets:         targets,
		Overrides:       policyOverridesToInstaller(pol),
		EnableDiscovery: shouldEnableSystemDiscovery(homeDir),
	})
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("自检失败: %v\n", "doctor failed: %v\n"), err)
		return 1
	}
	for _, item := range items {
		mark := "MISSING"
		if item.Installed {
			mark = "OK"
		}
		fmt.Fprintf(stdout, "hook[%s]: %s (%s) %s\n", item.Target, mark, item.ConfigPath, item.Detail)
	}
	return 0
}

func buildCLIMCPOptions(userHome string, targets []installer.Target, cfg config.Config, pol policy.Policy) installer.MCPOptions {
	return installer.MCPOptions{
		HomeDir:         userHome,
		Targets:         targets,
		Endpoint:        installer.BuildMCPEndpoint(cfg.ServerURL),
		APIKey:          strings.TrimSpace(cfg.APIKey),
		Overrides:       policyOverridesToInstaller(pol),
		EnableDiscovery: shouldEnableSystemDiscovery(userHome),
	}
}

// ExecuteMCPCommand runs the `mcp` subcommand (`status` default, `install`, or `uninstall`).
func ExecuteMCPCommand(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	sub := "status"
	subArgs := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = strings.ToLower(strings.TrimSpace(args[0]))
		subArgs = args[1:]
	}

	switch sub {
	case "status":
		return executeMCPStatus(subArgs, stdout, stderr, deps)
	case "install":
		return executeMCPInstall(subArgs, stdout, stderr, deps)
	case "uninstall":
		return executeMCPUninstall(subArgs, stdout, stderr, deps)
	default:
		fmt.Fprintf(stderr, i18n.Pick("未知的 mcp 子命令 %q，可选: status|install|uninstall\n", "unknown mcp subcommand %q (expected: status|install|uninstall)\n"), sub)
		return 1
	}
}

func executeMCPStatus(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("mcp status", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	jsonFlag := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("无效的工具目标: %v\n", "invalid targets: %v\n"), err)
		return 1
	}
	homeDir, err := resolveCLIUserHome(deps.UserHome)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("解析用户主目录失败: %v\n", "resolve home dir failed: %v\n"), err)
		return 1
	}

	cfg, _ := config.LoadFrom(deps.HomeDir)
	pol, _ := policy.LoadFrom(deps.HomeDir)
	items, err := installer.MCPStatus(buildCLIMCPOptions(homeDir, targets, cfg, pol))
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("检查 MCP 状态失败: %v\n", "mcp status failed: %v\n"), err)
		return 1
	}
	for i := range items {
		if pol.IsAgentDisabled(string(items[i].Target)) {
			items[i].AgentDisabled = true
		}
	}
	if *jsonFlag {
		payload := map[string]any{
			"ok":          true,
			"endpoint":    installer.BuildMCPEndpoint(cfg.ServerURL),
			"has_token":   strings.TrimSpace(cfg.APIKey) != "",
			"mcp_targets": items,
		}
		raw, mErr := json.MarshalIndent(payload, "", "  ")
		if mErr != nil {
			fmt.Fprintf(stderr, "marshal json: %v\n", mErr)
			return 1
		}
		fmt.Fprintln(stdout, string(raw))
		return 0
	}
	for _, item := range items {
		fmt.Fprintf(stdout, "mcp[%s]: %s (%s) %s\n", item.Target, item.Status, item.ConfigPath, item.Detail)
	}
	return 0
}

func executeMCPInstall(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("mcp install", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	dryRun := fs.Bool("dry-run", false, "preview changes without writing files")
	force := fs.Bool("force", false, "install even if target is not detected or API key is empty")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	parsedTargets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("无效的工具目标: %v\n", "invalid targets: %v\n"), err)
		return 1
	}
	homeDir, err := resolveCLIUserHome(deps.UserHome)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("解析用户主目录失败: %v\n", "resolve home dir failed: %v\n"), err)
		return 1
	}

	cfg, _ := config.LoadFrom(deps.HomeDir)
	if strings.TrimSpace(cfg.ServerURL) == "" {
		fmt.Fprintln(stderr, i18n.Pick("未配置 AgentFlow 服务端地址，请先执行 agent-flow login 或 init", "server_url is not configured; run agent-flow login or init first"))
		return 1
	}
	if strings.TrimSpace(cfg.APIKey) == "" && !*force {
		fmt.Fprintln(stderr, i18n.Pick("当前尚未登录获取访问令牌，请先执行 agent-flow login（或传 --force 跳过令牌校验）", "missing API token; run agent-flow login first (or pass --force)"))
		return 1
	}

	pol, _ := policy.LoadFrom(deps.HomeDir)
	targets := parsedTargets
	if strings.EqualFold(strings.TrimSpace(*targetsFlag), "all") && !*force {
		statuses, sErr := installer.MCPStatus(buildCLIMCPOptions(homeDir, parsedTargets, cfg, pol))
		if sErr != nil {
			fmt.Fprintf(stderr, i18n.Pick("检测 AI 工具失败: %v\n", "detect mcp targets failed: %v\n"), sErr)
			return 1
		}
		var detected []installer.Target
		for _, item := range statuses {
			if item.Detected && !pol.IsAgentDisabled(string(item.Target)) {
				detected = append(detected, item.Target)
			}
		}
		if len(detected) == 0 {
			fmt.Fprintln(stdout, i18n.Pick("未检测到已安装的 AI 工具；可传入 --targets <tool> --force 强制写入", "no detected AI tools found; pass --targets <tool> --force to force install"))
			return 0
		}
		targets = detected
	}

	opts := buildCLIMCPOptions(homeDir, targets, cfg, pol)
	opts.DryRun = *dryRun
	opts.RequireDetected = !*force
	results, err := installer.InstallMCP(opts)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("配置 MCP 失败: %v\n", "mcp install failed: %v\n"), err)
		return 1
	}
	for _, r := range results {
		fmt.Fprintf(stdout, "[%s] %s (%s) %s\n", r.Status, r.Target, r.ConfigPath, r.Message)
	}
	return 0
}

func executeMCPUninstall(args []string, stdout, stderr io.Writer, deps CLIDeps) int {
	fs := flag.NewFlagSet("mcp uninstall", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	dryRun := fs.Bool("dry-run", false, "preview changes without writing files")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("无效的工具目标: %v\n", "invalid targets: %v\n"), err)
		return 1
	}
	homeDir, err := resolveCLIUserHome(deps.UserHome)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("解析用户主目录失败: %v\n", "resolve home dir failed: %v\n"), err)
		return 1
	}

	cfg, _ := config.LoadFrom(deps.HomeDir)
	pol, _ := policy.LoadFrom(deps.HomeDir)
	opts := buildCLIMCPOptions(homeDir, targets, cfg, pol)
	opts.DryRun = *dryRun
	results, err := installer.UninstallMCP(opts)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("移除 MCP 失败: %v\n", "mcp uninstall failed: %v\n"), err)
		return 1
	}
	for _, r := range results {
		fmt.Fprintf(stdout, "[%s] %s (%s) %s\n", r.Status, r.Target, r.ConfigPath, r.Message)
	}
	return 0
}
