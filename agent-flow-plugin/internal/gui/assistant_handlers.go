package gui

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/installer"
)

type assistantManager struct {
	srv                 *Server
	store               *assistant.Store
	runner              *assistant.Runner
	scheduler           *assistant.Scheduler
	detectEngines       func(userHome string, hookTargets []installer.DoctorItem, mcpCfg assistant.MCPConfig) []assistant.EngineInfo
	launchTerminalLogin func(ctx context.Context, req assistant.TerminalLoginRequest) (assistant.TerminalLoginResult, error)

	mu         sync.Mutex
	activeRuns map[string]context.CancelFunc
	baseCtx    context.Context
}

func newAssistantManager(srv *Server) *assistantManager {
	st, _ := assistant.NewStore(srv.homeDir)
	am := &assistantManager{
		srv:                 srv,
		store:               st,
		runner:              assistant.NewRunner(),
		detectEngines:       assistant.DetectEngines,
		launchTerminalLogin: assistant.LaunchEngineLoginTerminal,
		activeRuns:          make(map[string]context.CancelFunc),
		baseCtx:             context.Background(),
	}
	if st != nil {
		am.scheduler = assistant.NewScheduler(assistant.SchedulerOptions{
			Store: st,
			Now:   srv.now,
			Execute: func(ctx context.Context, job assistant.DueJob) error {
				return am.executeScheduledReport(ctx, job)
			},
		})
	}
	return am
}

func (am *assistantManager) startScheduler(ctx context.Context) {
	if am == nil {
		return
	}
	am.mu.Lock()
	am.baseCtx = ctx
	am.mu.Unlock()
	if am.scheduler != nil {
		am.scheduler.Start(ctx)
	}
}

func (am *assistantManager) shutdown() {
	if am == nil {
		return
	}
	am.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(am.activeRuns))
	for _, fn := range am.activeRuns {
		cancels = append(cancels, fn)
	}
	am.activeRuns = make(map[string]context.CancelFunc)
	am.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
}

func (am *assistantManager) registerRun(runID string, cancel context.CancelFunc) {
	am.mu.Lock()
	if am.activeRuns == nil {
		am.activeRuns = make(map[string]context.CancelFunc)
	}
	am.activeRuns[runID] = cancel
	am.mu.Unlock()
}

func (am *assistantManager) unregisterRun(runID string) {
	am.mu.Lock()
	delete(am.activeRuns, runID)
	am.mu.Unlock()
}

func (am *assistantManager) abortRun(runID string) bool {
	am.mu.Lock()
	cancel, ok := am.activeRuns[runID]
	am.mu.Unlock()
	if ok && cancel != nil {
		cancel()
		return true
	}
	return false
}

func (am *assistantManager) activeRunCount() int {
	am.mu.Lock()
	defer am.mu.Unlock()
	return len(am.activeRuns)
}

func (am *assistantManager) contextBundle(ctx context.Context) (config.Config, assistant.MCPConfig, assistant.RoleContext, []assistant.EngineInfo) {
	cfg, _ := config.LoadFrom(am.srv.homeDir)
	mcpCfg := assistant.BuildMCPConfig(cfg)
	_, authMe, _ := am.srv.checkRemoteAuthStatus(ctx, cfg, false)
	rc := assistant.RoleContextFromAuth(authMe, cfg)

	hookItems, _ := installer.Doctor(am.srv.installerOptions(installer.AllTargets()))
	detectFn := am.detectEngines
	if detectFn == nil {
		detectFn = assistant.DetectEngines
	}
	engines := detectFn(am.srv.userHome, hookItems, mcpCfg)
	return cfg, mcpCfg, rc, engines
}

type engineNotInstalledError struct {
	EngineID assistant.EngineID
	Engine   assistant.EngineInfo
	HasInfo  bool
	Message  string
}

func (e *engineNotInstalledError) Error() string {
	return e.Message
}

func newEngineNotInstalledError(reqEngine assistant.EngineID, engInfo assistant.EngineInfo, hasInfo bool) *engineNotInstalledError {
	msg := i18n.Pick(
		"未检测到可用的本地 AI CLI 工具（claude / codex / agy / cursor-agent / codebuddy）",
		"No local AI CLI tool found (claude / codex / agy / cursor-agent / codebuddy).",
	)
	if reqEngine != "" {
		hint := ""
		if hasInfo && engInfo.InstallHint != "" {
			hint = i18n.Pickf("（安装参考：%s）", " (Install hint: %s)", engInfo.InstallHint)
		}
		msg = i18n.Pickf("本地未检测到可用的 %s CLI 工具%s", "Local %s CLI tool is not installed or unavailable%s.", assistant.EngineDisplayName(reqEngine), hint)
	}
	return &engineNotInstalledError{
		EngineID: reqEngine,
		Engine:   engInfo,
		HasInfo:  hasInfo,
		Message:  msg,
	}
}

func writeEngineNotInstalledError(w http.ResponseWriter, err *engineNotInstalledError) {
	resp := map[string]any{
		"error": err.Message,
		"code":  "engine_not_installed",
	}
	if err.HasInfo {
		resp["engine"] = err.Engine
	}
	writeJSON(w, http.StatusBadRequest, resp)
}

func findEngineInfo(engines []assistant.EngineInfo, id assistant.EngineID) (assistant.EngineInfo, bool) {
	for _, e := range engines {
		if e.ID == id {
			return e, true
		}
	}
	return assistant.EngineInfo{}, false
}

// =========================================================
// HTTP Handlers
// =========================================================

func (s *Server) handleAssistantStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.assistant == nil || s.assistant.store == nil {
		writeError(w, http.StatusInternalServerError, "assistant store unavailable")
		return
	}

	_, mcpCfg, rc, engines := s.assistant.contextBundle(r.Context())
	settings, err := s.assistant.store.LoadSettings()
	if err != nil {
		settings = assistant.DefaultSettings()
	}

	if settings.DefaultEngine == "" || !engineIsAvailable(engines, settings.DefaultEngine) {
		if picked := assistant.PickDefaultEngine(engines, settings.DefaultEngine); picked != "" {
			settings.DefaultEngine = picked
		}
	}

	mcpCheck := assistant.MCPCheckResult{
		Configured: mcpCfg.Configured,
		Endpoint:   mcpCfg.Endpoint,
	}
	checkLive := r.URL.Query().Get("check_mcp") == "1" || strings.EqualFold(r.URL.Query().Get("check_mcp"), "true")
	if checkLive && mcpCfg.Configured {
		mcpCheck = assistant.TestMCPConnection(r.Context(), mcpCfg)
	}

	templates := assistant.BuiltinTemplates(rc)
	if len(settings.CustomTemplates) > 0 {
		templates = append(templates, settings.CustomTemplates...)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"engines":               engines,
		"mcp":                   mcpCheck,
		"role_context":          rc,
		"config":                settings,
		"templates":             templates,
		"default_daily_prompt":  assistant.DefaultReportPrompt("daily", rc),
		"default_weekly_prompt": assistant.DefaultReportPrompt("weekly", rc),
		"active_runs":           s.assistant.activeRunCount(),
	})
}

func engineIsAvailable(engines []assistant.EngineInfo, id assistant.EngineID) bool {
	for _, e := range engines {
		if e.ID == id {
			return e.Available
		}
	}
	return false
}

func (s *Server) handleAssistantConfig(w http.ResponseWriter, r *http.Request) {
	if s.assistant == nil || s.assistant.store == nil {
		writeError(w, http.StatusInternalServerError, "assistant store unavailable")
		return
	}
	switch r.Method {
	case http.MethodGet:
		settings, err := s.assistant.store.LoadSettings()
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, settings)

	case http.MethodPut, http.MethodPost:
		var req struct {
			DefaultEngine             assistant.EngineID         `json:"default_engine,omitempty"`
			DefaultPermission         assistant.PermissionMode   `json:"default_permission,omitempty"`
			AutoSyncMCP               *bool                      `json:"auto_sync_mcp,omitempty"`
			RelayAutoAnalyzeArtifacts *bool                      `json:"relay_auto_analyze_artifacts,omitempty"`
			RelayAutoAnalyzeEngine    *string                    `json:"relay_auto_analyze_engine,omitempty"`
			DailyReport               *assistant.ReportSchedule  `json:"daily_report,omitempty"`
			WeeklyReport              *assistant.ReportSchedule  `json:"weekly_report,omitempty"`
			CustomTemplates           []assistant.PromptTemplate `json:"custom_templates,omitempty"`
		}
		if err := decodeJSONBody(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		saved, err := s.assistant.store.UpdateSettings(func(cur *assistant.AssistantSettings) {
			if req.DefaultEngine != "" {
				norm := assistant.NormalizeEngineID(string(req.DefaultEngine))
				if assistant.IsValidEngine(norm) {
					cur.DefaultEngine = norm
				}
			}
			if req.DefaultPermission == assistant.ModeReadOnly || req.DefaultPermission == assistant.ModeFull {
				cur.DefaultPermission = req.DefaultPermission
			}
			if req.AutoSyncMCP != nil {
				cur.AutoSyncMCP = *req.AutoSyncMCP
			}
			if req.RelayAutoAnalyzeArtifacts != nil {
				cur.RelayAutoAnalyzeArtifacts = *req.RelayAutoAnalyzeArtifacts
			}
			if req.RelayAutoAnalyzeEngine != nil {
				raw := strings.TrimSpace(*req.RelayAutoAnalyzeEngine)
				if raw == "" {
					cur.RelayAutoAnalyzeEngine = ""
				} else {
					norm := assistant.NormalizeEngineID(raw)
					if assistant.IsValidEngine(norm) {
						cur.RelayAutoAnalyzeEngine = norm
					}
				}
			}

			if req.DailyReport != nil {
				// Update daily schedule while preserving runtime tracking fields.
				cur.DailyReport.Enabled = req.DailyReport.Enabled
				if strings.TrimSpace(req.DailyReport.Time) != "" {
					cur.DailyReport.Time = strings.TrimSpace(req.DailyReport.Time)
				}
				cur.DailyReport.WorkdaysOnly = req.DailyReport.WorkdaysOnly
				cur.DailyReport.Engine = assistant.NormalizeEngineID(string(req.DailyReport.Engine))
				cur.DailyReport.Prompt = req.DailyReport.Prompt
			}

			if req.WeeklyReport != nil {
				// Update weekly schedule while preserving runtime tracking fields.
				cur.WeeklyReport.Enabled = req.WeeklyReport.Enabled
				if strings.TrimSpace(req.WeeklyReport.Time) != "" {
					cur.WeeklyReport.Time = strings.TrimSpace(req.WeeklyReport.Time)
				}
				if req.WeeklyReport.Weekday >= 0 && req.WeeklyReport.Weekday <= 6 {
					cur.WeeklyReport.Weekday = req.WeeklyReport.Weekday
				}
				cur.WeeklyReport.Engine = assistant.NormalizeEngineID(string(req.WeeklyReport.Engine))
				cur.WeeklyReport.Prompt = req.WeeklyReport.Prompt
			}

			if req.CustomTemplates != nil {
				cleaned := make([]assistant.PromptTemplate, 0, len(req.CustomTemplates))
				for _, t := range req.CustomTemplates {
					name := strings.TrimSpace(t.Name)
					prompt := strings.TrimSpace(t.Prompt)
					if name == "" || prompt == "" {
						continue
					}
					id := strings.TrimSpace(t.ID)
					if id == "" {
						id = assistant.NewID("tpl")
					}
					cleaned = append(cleaned, assistant.PromptTemplate{
						ID:          id,
						Name:        name,
						Description: strings.TrimSpace(t.Description),
						Prompt:      prompt,
						Category:    "custom",
						Builtin:     false,
					})
				}
				cur.CustomTemplates = cleaned
			}
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "config": saved})

	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleAssistantMCPSync(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Engine string `json:"engine"`
	}
	_ = decodeJSONBody(r, &body)

	_, mcpCfg, _, engines := s.assistant.contextBundle(r.Context())
	if !mcpCfg.Configured {
		writeError(w, http.StatusBadRequest, i18n.Pick("请先在「设置」中登录或配置服务端连接地址与密钥", "Please sign in or configure the server URL and API key in Settings first."))
		return
	}

	targetEngine := assistant.NormalizeEngineID(body.Engine)
	results := make(map[string]string)

	for _, eng := range engines {
		if targetEngine != "" && eng.ID != targetEngine {
			continue
		}
		if eng.MCPMode != "managed" || !eng.Available {
			continue
		}
		if err := assistant.SyncManagedMCP(r.Context(), eng.ID, eng.BinaryPath, s.userHome, mcpCfg); err != nil {
			results[string(eng.ID)] = "error: " + err.Error()
		} else {
			results[string(eng.ID)] = "ok"
		}
	}

	mcpCheck := assistant.TestMCPConnection(r.Context(), mcpCfg)
	hookItems, _ := installer.Doctor(s.installerOptions(installer.AllTargets()))
	updatedEngines := assistant.DetectEngines(s.userHome, hookItems, mcpCfg)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      mcpCheck.Connected,
		"results": results,
		"mcp":     mcpCheck,
		"engines": updatedEngines,
	})
}

func (s *Server) handleAssistantEngineLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.assistant == nil {
		writeError(w, http.StatusInternalServerError, "assistant unavailable")
		return
	}

	var body struct {
		Engine string `json:"engine"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	reqEngine := assistant.NormalizeEngineID(body.Engine)
	if !assistant.IsValidEngine(reqEngine) {
		writeError(w, http.StatusBadRequest, i18n.Pickf("不支持的本地工具: %s", "Unsupported local tool: %s", strings.TrimSpace(body.Engine)))
		return
	}

	_, _, _, engines := s.assistant.contextBundle(r.Context())
	engInfo, ok := findEngineInfo(engines, reqEngine)
	if !ok || !engInfo.Available {
		writeEngineNotInstalledError(w, newEngineNotInstalledError(reqEngine, engInfo, ok))
		return
	}

	launchFn := s.assistant.launchTerminalLogin
	if launchFn == nil {
		launchFn = assistant.LaunchEngineLoginTerminal
	}
	res, err := launchFn(r.Context(), assistant.TerminalLoginRequest{
		Engine:     engInfo.ID,
		BinaryPath: engInfo.BinaryPath,
		UserHome:   s.userHome,
		HomeDir:    s.homeDir,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"engine":      res.Engine,
		"engine_name": res.EngineName,
		"login_cmd":   res.LoginCmd,
		"terminal":    res.Terminal,
		"script_path": res.ScriptPath,
		"message":     i18n.Pickf("已打开本地终端（%s）引导登录 %s", "Opened local terminal (%s) to sign in to %s", res.Terminal, res.EngineName),
	})
}

func (s *Server) handleAssistantChats(w http.ResponseWriter, r *http.Request) {
	if s.assistant == nil || s.assistant.store == nil {
		writeError(w, http.StatusInternalServerError, "assistant store unavailable")
		return
	}
	switch r.Method {
	case http.MethodGet:
		chats, err := s.assistant.store.ListChats()
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"chats": chats})

	case http.MethodPost:
		var body struct {
			Title          string `json:"title"`
			Engine         string `json:"engine"`
			PermissionMode string `json:"permission_mode"`
		}
		_ = decodeJSONBody(r, &body)

		_, mcpCfg, _, engines := s.assistant.contextBundle(r.Context())
		settings, _ := s.assistant.store.LoadSettings()
		eng := assistant.NormalizeEngineID(body.Engine)
		if eng == "" || !assistant.IsValidEngine(eng) {
			eng = assistant.PickDefaultEngine(engines, settings.DefaultEngine)
		}
		perm := assistant.PermissionMode(strings.TrimSpace(body.PermissionMode))
		if perm != assistant.ModeFull {
			perm = assistant.ModeReadOnly
		}
		title := strings.TrimSpace(body.Title)
		if title == "" {
			title = i18n.Pick("新对话", "New Chat")
		}
		nowStr := s.now().UTC().Format(time.RFC3339)
		chat := assistant.ChatSession{
			ID:             assistant.NewID("chat"),
			Title:          title,
			Engine:         eng,
			PermissionMode: perm,
			WorkspacePath:  assistant.AssistantWorkspaceDir(s.homeDir),
			CreatedAt:      nowStr,
			UpdatedAt:      nowStr,
			Messages:       []assistant.ChatMessage{},
		}
		_ = mcpCfg
		if err := s.assistant.store.SaveChat(chat); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "chat": chat})

	case http.MethodDelete:
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			writeError(w, http.StatusBadRequest, "id is required")
			return
		}
		if err := s.assistant.store.DeleteChat(id); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleAssistantChatDetail(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "id is required")
		return
	}
	chat, err := s.assistant.store.GetChat(id)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, "chat not found")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"chat": chat})
}

func (s *Server) handleAssistantChatSend(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		ChatID         string `json:"chat_id"`
		Prompt         string `json:"prompt"`
		Engine         string `json:"engine"`
		PermissionMode string `json:"permission_mode"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	userPrompt := strings.TrimSpace(body.Prompt)
	if userPrompt == "" {
		writeError(w, http.StatusBadRequest, i18n.Pick("请输入对话内容", "Please enter a message."))
		return
	}

	_, mcpCfg, rc, engines := s.assistant.contextBundle(r.Context())
	settings, _ := s.assistant.store.LoadSettings()

	reqEngine := assistant.NormalizeEngineID(body.Engine)
	if reqEngine == "" {
		reqEngine = assistant.PickDefaultEngine(engines, settings.DefaultEngine)
	}
	engInfo, ok := findEngineInfo(engines, reqEngine)
	if !ok || !engInfo.Available {
		writeEngineNotInstalledError(w, newEngineNotInstalledError(reqEngine, engInfo, ok))
		return
	}

	perm := assistant.PermissionMode(strings.TrimSpace(body.PermissionMode))
	if perm != assistant.ModeFull {
		perm = assistant.ModeReadOnly
	}

	nowStr := s.now().UTC().Format(time.RFC3339)
	var chat *assistant.ChatSession
	if strings.TrimSpace(body.ChatID) != "" {
		if existing, err := s.assistant.store.GetChat(body.ChatID); err == nil {
			chat = existing
		}
	}
	if chat == nil {
		chat = &assistant.ChatSession{
			ID:             assistant.NewID("chat"),
			Title:          truncateTitle(userPrompt, 26),
			Engine:         reqEngine,
			PermissionMode: perm,
			WorkspacePath:  assistant.AssistantWorkspaceDir(s.homeDir),
			CreatedAt:      nowStr,
			UpdatedAt:      nowStr,
			Messages:       []assistant.ChatMessage{},
		}
	} else {
		if chat.Engine != reqEngine {
			// Switching CLI engine resets external resume ID.
			chat.ExternalSessionID = ""
		}
		chat.Engine = reqEngine
		chat.PermissionMode = perm
		if chat.Title == "" || chat.Title == "新对话" || chat.Title == "New Chat" {
			chat.Title = truncateTitle(userPrompt, 26)
		}
		chat.UpdatedAt = nowStr
	}

	userMsg := assistant.ChatMessage{
		ID:        assistant.NewID("msg"),
		Role:      "user",
		Content:   userPrompt,
		CreatedAt: nowStr,
	}
	assistantMsgID := assistant.NewID("msg")
	assistantMsg := assistant.ChatMessage{
		ID:        assistantMsgID,
		Role:      "assistant",
		Content:   "",
		Engine:    reqEngine,
		Status:    "streaming",
		CreatedAt: nowStr,
	}
	chat.Messages = append(chat.Messages, userMsg, assistantMsg)
	if err := s.assistant.store.SaveChat(*chat); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	effectivePrompt := buildEffectiveChatPrompt(chat, userPrompt, rc, perm, mcpCfg)
	extSessionID := chat.ExternalSessionID

	runID := assistant.NewID("run")
	s.assistant.mu.Lock()
	baseCtx := s.assistant.baseCtx
	s.assistant.mu.Unlock()
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(baseCtx, 5*time.Minute)
	s.assistant.registerRun(runID, cancel)

	go func(chatID, msgID, rID string, eng assistant.EngineInfo, pMode assistant.PermissionMode, extSID, promptStr string, autoSync bool) {
		defer cancel()
		defer s.assistant.unregisterRun(rID)

		var toolMu sync.Mutex
		var toolList []assistant.ToolEvent

		res, runErr := s.assistant.runner.Run(runCtx, assistant.RunRequest{
			Engine:            eng.ID,
			BinaryPath:        eng.BinaryPath,
			Prompt:            promptStr,
			ExternalSessionID: extSID,
			Permission:        pMode,
			IsScheduled:       false,
			WorkspaceDir:      assistant.AssistantWorkspaceDir(s.homeDir),
			UserHome:          s.userHome,
			HomeDir:           s.homeDir,
			MCP:               mcpCfg,
			AutoSyncMCP:       autoSync,
			OnEvent: func(ev assistant.StreamEvent) {
				if ev.DeltaText == "" && ev.ToolEvent == nil {
					return
				}
				if ev.ToolEvent != nil {
					toolMu.Lock()
					toolList = appendOrUpdateTool(toolList, *ev.ToolEvent)
					toolMu.Unlock()
				}
				s.Broadcast("assistant_chat_delta", map[string]any{
					"run_id":     rID,
					"chat_id":    chatID,
					"message_id": msgID,
					"delta":      ev.DeltaText,
					"tool_event": ev.ToolEvent,
				})
			},
		})

		status := "done"
		errStr := ""
		authRequired := false
		var authHint assistant.AuthRequirement
		if runErr != nil {
			if errors.Is(runErr, context.Canceled) {
				status = "aborted"
			} else {
				status = "error"
				errStr = runErr.Error()
			}
		}
		if status != "aborted" {
			authHint = assistant.DetectAuthRequired(eng.ID, errStr, res.Content, res.Stderr)
			if authHint.Required {
				authRequired = true
				if status == "done" {
					status = "error"
					if trimmed := strings.TrimSpace(res.Content); trimmed != "" {
						errStr = trimmed
					} else {
						errStr = authHint.Reason
					}
				}
			}
		}

		// Persist final result back into chat session.
		chatTitle := i18n.Pick("AI 助手对话", "AI Assistant Chat")
		if latest, loadErr := s.assistant.store.GetChat(chatID); loadErr == nil {
			if strings.TrimSpace(latest.Title) != "" {
				chatTitle = strings.TrimSpace(latest.Title)
			}
			if res.ExternalSessionID != "" {
				latest.ExternalSessionID = res.ExternalSessionID
			}
			latest.UpdatedAt = s.now().UTC().Format(time.RFC3339)
			for i := len(latest.Messages) - 1; i >= 0; i-- {
				if latest.Messages[i].ID == msgID {
					latest.Messages[i].Content = res.Content
					if len(res.ToolCalls) > 0 {
						latest.Messages[i].ToolCalls = res.ToolCalls
					} else if len(toolList) > 0 {
						latest.Messages[i].ToolCalls = toolList
					}
					latest.Messages[i].Status = status
					latest.Messages[i].Error = errStr
					latest.Messages[i].AuthRequired = authRequired
					latest.Messages[i].DurationMs = res.DurationMs
					break
				}
			}
			_ = s.assistant.store.SaveChat(*latest)
		}

		donePayload := map[string]any{
			"run_id":              rID,
			"chat_id":             chatID,
			"message_id":          msgID,
			"engine":              eng.ID,
			"status":              status,
			"content":             res.Content,
			"tool_calls":          res.ToolCalls,
			"error":               errStr,
			"auth_required":       authRequired,
			"duration_ms":         res.DurationMs,
			"external_session_id": res.ExternalSessionID,
		}
		if authRequired {
			donePayload["auth_hint"] = authHint
		}
		s.Broadcast("assistant_chat_done", donePayload)

		assistantTitle := i18n.Pick("AgentFlow AI 助手", "AgentFlow AI Assistant")
		if status == "done" {
			s.sendDesktopNotification(assistantTitle, i18n.Pickf("%s · 回答完毕", "%s · Response Ready", chatTitle), truncateNotifyBody(res.Content, 80), "assistant", map[string]string{
				"subtab":  "chat",
				"chat_id": chatID,
			})
		} else if status == "error" {
			s.sendDesktopNotification(assistantTitle, i18n.Pickf("%s · 回答失败", "%s · Request Failed", chatTitle), truncateNotifyBody(errStr, 80), "assistant", map[string]string{
				"subtab":  "chat",
				"chat_id": chatID,
			})
		}
	}(chat.ID, assistantMsgID, runID, engInfo, perm, extSessionID, effectivePrompt, settings.AutoSyncMCP)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"run_id":     runID,
		"chat_id":    chat.ID,
		"message_id": assistantMsgID,
		"chat":       chat,
	})
}

func (s *Server) handleAssistantChatAbort(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		RunID string `json:"run_id"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	runID := strings.TrimSpace(body.RunID)
	if runID == "" {
		writeError(w, http.StatusBadRequest, "run_id is required")
		return
	}
	aborted := s.assistant.abortRun(runID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "aborted": aborted})
}

func (s *Server) handleAssistantReports(w http.ResponseWriter, r *http.Request) {
	if s.assistant == nil || s.assistant.store == nil {
		writeError(w, http.StatusInternalServerError, "assistant store unavailable")
		return
	}
	switch r.Method {
	case http.MethodGet:
		kind := strings.TrimSpace(r.URL.Query().Get("kind"))
		limit := 50
		if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
			if n, err := strconv.Atoi(rawLim); err == nil && n > 0 {
				limit = n
			}
		}
		items, err := s.assistant.store.ListReports(kind, limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"reports": items})

	case http.MethodDelete:
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			writeError(w, http.StatusBadRequest, "id is required")
			return
		}
		if err := s.assistant.store.DeleteReport(id); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleAssistantReportDetail(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "id is required")
		return
	}
	rec, err := s.assistant.store.GetReport(id)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, "report not found")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"report": rec})
}

func (s *Server) handleAssistantReportExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "id is required")
		return
	}
	rec, err := s.assistant.store.GetReport(id)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, "report not found")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	filename := fmt.Sprintf("agentflow-%s-%s.md", rec.Kind, rec.PeriodKey)
	if rec.PeriodKey == "" {
		filename = fmt.Sprintf("agentflow-%s.md", rec.ID)
	}
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(rec.Content))
}

func (s *Server) handleAssistantReportGenerate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Kind   string `json:"kind"`
		Engine string `json:"engine"`
		Prompt string `json:"prompt"`
	}
	_ = decodeJSONBody(r, &body)

	kind := strings.ToLower(strings.TrimSpace(body.Kind))
	if kind != "daily" && kind != "weekly" && kind != "manual" {
		kind = "daily"
	}

	now := s.now().In(time.Local)
	periodKey := now.Format("2006-01-02")
	if kind == "weekly" {
		y, wk := now.ISOWeek()
		periodKey = fmt.Sprintf("%04d-W%02d", y, wk)
	}

	rec, err := s.assistant.startReportGeneration(r.Context(), reportGenRequest{
		Kind:         kind,
		PeriodKey:    periodKey,
		TriggeredBy:  "manual",
		Engine:       assistant.NormalizeEngineID(body.Engine),
		CustomPrompt: body.Prompt,
	})
	if err != nil {
		var notInstalledErr *engineNotInstalledError
		if errors.As(err, &notInstalledErr) {
			writeEngineNotInstalledError(w, notInstalledErr)
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"report": rec,
	})
}

type reportGenRequest struct {
	Kind         string
	PeriodKey    string
	TriggeredBy  string
	Engine       assistant.EngineID
	CustomPrompt string
}

func (am *assistantManager) executeScheduledReport(ctx context.Context, job assistant.DueJob) error {
	rec, err := am.startReportGeneration(ctx, reportGenRequest{
		Kind:        job.Kind,
		PeriodKey:   job.PeriodKey,
		TriggeredBy: job.TriggeredBy,
	})
	if err != nil {
		_, _ = am.store.UpdateSettings(func(s *assistant.AssistantSettings) {
			if job.Kind == "daily" {
				s.DailyReport.LastRunPeriod = job.PeriodKey
				s.DailyReport.LastRunAt = am.srv.now().UTC().Format(time.RFC3339)
				s.DailyReport.LastStatus = "error"
				s.DailyReport.LastError = err.Error()
			} else if job.Kind == "weekly" {
				s.WeeklyReport.LastRunPeriod = job.PeriodKey
				s.WeeklyReport.LastRunAt = am.srv.now().UTC().Format(time.RFC3339)
				s.WeeklyReport.LastStatus = "error"
				s.WeeklyReport.LastError = err.Error()
			}
		})
		return err
	}
	_ = rec
	return nil
}

func (am *assistantManager) startReportGeneration(ctx context.Context, req reportGenRequest) (assistant.ReportRecord, error) {
	_, mcpCfg, rc, engines := am.contextBundle(ctx)
	settings, _ := am.store.LoadSettings()

	var engInfo assistant.EngineInfo
	var ok bool
	if req.TriggeredBy == "manual" && req.Engine != "" {
		engInfo, ok = findEngineInfo(engines, req.Engine)
		if !ok || !engInfo.Available {
			return assistant.ReportRecord{}, newEngineNotInstalledError(req.Engine, engInfo, ok)
		}
	} else {
		preferred := req.Engine
		if preferred == "" {
			if req.Kind == "weekly" && settings.WeeklyReport.Engine != "" {
				preferred = settings.WeeklyReport.Engine
			} else if req.Kind == "daily" && settings.DailyReport.Engine != "" {
				preferred = settings.DailyReport.Engine
			} else {
				preferred = settings.DefaultEngine
			}
		}
		chosenEngine := assistant.PickDefaultEngine(engines, preferred)
		if chosenEngine == "" {
			if preferred != "" {
				engInfo, ok = findEngineInfo(engines, preferred)
				return assistant.ReportRecord{}, newEngineNotInstalledError(preferred, engInfo, ok)
			}
			return assistant.ReportRecord{}, newEngineNotInstalledError("", assistant.EngineInfo{}, false)
		}
		engInfo, ok = findEngineInfo(engines, chosenEngine)
		if !ok || !engInfo.Available {
			return assistant.ReportRecord{}, newEngineNotInstalledError(chosenEngine, engInfo, ok)
		}
	}

	customPrompt := strings.TrimSpace(req.CustomPrompt)
	if customPrompt == "" {
		if req.Kind == "weekly" {
			customPrompt = settings.WeeklyReport.Prompt
		} else if req.Kind == "daily" {
			customPrompt = settings.DailyReport.Prompt
		}
	}

	now := am.srv.now()
	fullPrompt := assistant.BuildReportPrompt(req.Kind, customPrompt, rc, now)
	title := buildReportTitle(req.Kind, req.PeriodKey, rc)

	rec := assistant.ReportRecord{
		ID:                assistant.NewID("rep"),
		Kind:              req.Kind,
		PeriodKey:         req.PeriodKey,
		Title:             title,
		Role:              rc.Role,
		ScopeLabel:        rc.ScopeLabel,
		IncludesTeamScope: rc.IsAdmin,
		Engine:            engInfo.ID,
		Prompt:            customPrompt,
		Content:           "",
		Status:            "running",
		TriggeredBy:       req.TriggeredBy,
		CreatedAt:         now.UTC().Format(time.RFC3339),
	}
	if err := am.store.SaveReport(rec); err != nil {
		return assistant.ReportRecord{}, err
	}

	am.mu.Lock()
	baseCtx := am.baseCtx
	am.mu.Unlock()
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(baseCtx, 5*time.Minute)
	am.registerRun(rec.ID, cancel)

	am.srv.Broadcast("assistant_report_progress", map[string]any{
		"report_id":    rec.ID,
		"kind":         rec.Kind,
		"period_key":   rec.PeriodKey,
		"title":        rec.Title,
		"status":       "running",
		"triggered_by": rec.TriggeredBy,
	})

	go func(record assistant.ReportRecord, eng assistant.EngineInfo, promptStr string, autoSync bool) {
		defer cancel()
		defer am.unregisterRun(record.ID)

		res, runErr := am.runner.Run(runCtx, assistant.RunRequest{
			Engine:       eng.ID,
			BinaryPath:   eng.BinaryPath,
			Prompt:       promptStr,
			Permission:   assistant.ModeReadOnly, // Scheduled & manual reports always run read-only
			IsScheduled:  true,
			WorkspaceDir: assistant.AssistantWorkspaceDir(am.srv.homeDir),
			UserHome:     am.srv.userHome,
			HomeDir:      am.srv.homeDir,
			MCP:          mcpCfg,
			AutoSyncMCP:  autoSync,
		})

		record.Content = res.Content
		record.DurationMs = res.DurationMs
		if runErr != nil {
			record.Status = "error"
			record.Error = runErr.Error()
		} else if strings.TrimSpace(res.Content) == "" {
			record.Status = "error"
			record.Error = i18n.Pick("本地 CLI 未返回报告内容", "Local CLI returned empty report content")
		} else {
			record.Status = "done"
			record.Error = ""
		}
		var repAuthHint assistant.AuthRequirement
		if !errors.Is(runErr, context.Canceled) {
			repAuthHint = assistant.DetectAuthRequired(eng.ID, record.Error, res.Content, res.Stderr)
			if repAuthHint.Required {
				record.AuthRequired = true
				record.Status = "error"
				if strings.TrimSpace(record.Error) == "" {
					if trimmed := strings.TrimSpace(res.Content); trimmed != "" {
						record.Error = trimmed
					} else {
						record.Error = repAuthHint.Reason
					}
				}
			}
		}
		_ = am.store.SaveReport(record)

		if record.Kind == "daily" || record.Kind == "weekly" {
			_, _ = am.store.UpdateSettings(func(s *assistant.AssistantSettings) {
				target := &s.DailyReport
				if record.Kind == "weekly" {
					target = &s.WeeklyReport
				}
				target.LastRunPeriod = record.PeriodKey
				target.LastRunAt = am.srv.now().UTC().Format(time.RFC3339)
				target.LastStatus = record.Status
				target.LastError = record.Error
			})
		}

		repDonePayload := map[string]any{
			"report_id":     record.ID,
			"kind":          record.Kind,
			"period_key":    record.PeriodKey,
			"title":         record.Title,
			"engine":        eng.ID,
			"status":        record.Status,
			"error":         record.Error,
			"auth_required": record.AuthRequired,
			"triggered_by":  record.TriggeredBy,
		}
		if record.AuthRequired {
			repDonePayload["auth_hint"] = repAuthHint
		}
		am.srv.Broadcast("assistant_report_done", repDonePayload)

		assistantTitle := i18n.Pick("AgentFlow AI 助手", "AgentFlow AI Assistant")
		if record.Status == "done" {
			am.srv.sendDesktopNotification(assistantTitle, record.Title, i18n.Pick("报告已生成，点击客户端查看或导出 Markdown。", "Report generated. Click to view or export Markdown."), "assistant", map[string]string{
				"subtab":    "reports",
				"report_id": record.ID,
			})
		} else {
			am.srv.sendDesktopNotification(assistantTitle, i18n.Pickf("%s 生成失败", "%s Generation Failed", record.Title), record.Error, "assistant", map[string]string{
				"subtab":    "reports",
				"report_id": record.ID,
			})
		}
	}(rec, engInfo, fullPrompt, settings.AutoSyncMCP)

	return rec, nil
}

func buildEffectiveChatPrompt(chat *assistant.ChatSession, userPrompt string, rc assistant.RoleContext, perm assistant.PermissionMode, mcpCfg assistant.MCPConfig) string {
	if chat != nil && strings.TrimSpace(chat.ExternalSessionID) != "" {
		return userPrompt
	}
	var sb strings.Builder
	sb.WriteString(assistant.BuildChatSystemPreamble(rc, perm, mcpCfg))
	// If resuming locally in a new CLI session after prior messages (e.g. engine switch), include recent turns.
	if chat != nil && len(chat.Messages) > 2 {
		sb.WriteString(i18n.Pick("\n【此前对话摘要】\n", "\n[Previous Conversation Summary]\n"))
		start := 0
		prev := chat.Messages[:len(chat.Messages)-2]
		if len(prev) > 6 {
			start = len(prev) - 6
		}
		for _, m := range prev[start:] {
			roleLabel := i18n.Pick("用户", "User")
			if m.Role == "assistant" {
				roleLabel = i18n.Pick("助手", "Assistant")
			}
			content := strings.TrimSpace(m.Content)
			if len([]rune(content)) > 400 {
				content = string([]rune(content)[:400]) + "..."
			}
			if content != "" {
				sb.WriteString(roleLabel + ": " + content + "\n")
			}
		}
	}
	sb.WriteString(i18n.Pick("\n【用户提问】\n", "\n[User Question]\n"))
	sb.WriteString(userPrompt)
	return sb.String()
}

func buildReportTitle(kind, periodKey string, rc assistant.RoleContext) string {
	scopeTag := i18n.Pick("个人", "Personal")
	if rc.IsAdmin {
		scopeTag = i18n.Pick("个人 + 团队", "Personal + Team")
	}
	switch kind {
	case "weekly":
		return i18n.Pickf("工作周报（%s · %s）", "Weekly Work Report (%s · %s)", periodKey, scopeTag)
	default:
		return i18n.Pickf("工作日报（%s · %s）", "Daily Work Report (%s · %s)", periodKey, scopeTag)
	}
}

func truncateTitle(s string, maxRunes int) string {
	trimmed := strings.Join(strings.Fields(strings.TrimSpace(s)), " ")
	runes := []rune(trimmed)
	if len(runes) <= maxRunes {
		return trimmed
	}
	return string(runes[:maxRunes]) + "..."
}

func appendOrUpdateTool(list []assistant.ToolEvent, ev assistant.ToolEvent) []assistant.ToolEvent {
	if ev.Name == "" && ev.Status != "" {
		for i := len(list) - 1; i >= 0; i-- {
			if list[i].Status == "running" {
				list[i].Status = ev.Status
				return list
			}
		}
		return list
	}
	for i := len(list) - 1; i >= 0; i-- {
		if list[i].Name == ev.Name && list[i].Status == "running" && ev.Status != "running" {
			list[i].Status = ev.Status
			return list
		}
	}
	return append(list, ev)
}
