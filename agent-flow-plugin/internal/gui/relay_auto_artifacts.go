package gui

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/remote"
	syncer "modelreporter/agent-flow/internal/sync"
)

const (
	maxAutoRelayArtifacts          = 10
	maxAutoRelayPromptCandidates   = 60
	maxAutoRelayWorkspaceScanFiles = 40
	maxAutoRelayTurnsPerSession    = 12
	maxAutoRelayPromptTurnsTotal   = 18
	relayAutoArtifactsTimeout      = 3 * time.Minute
)

type relayAutoArtifactsRequest struct {
	ShareID              string   `json:"share_id"`
	SessionID            string   `json:"session_id"`
	SessionIDs           []string `json:"session_ids"`
	WorkspacePath        string   `json:"workspace_path"`
	FilesTouched         []string `json:"files_touched"`
	Stage                string   `json:"stage"`
	Title                string   `json:"title"`
	HandoffNote          string   `json:"handoff_note"`
	ParentShareID        string   `json:"parent_share_id"`
	Mode                 string   `json:"mode"`
	Engine               string   `json:"engine"`
	AlreadyUploadedPaths []string `json:"already_uploaded_paths"`
}

type relayAnalyzeArtifactsRequest struct {
	SessionID     string   `json:"session_id"`
	SessionIDs    []string `json:"session_ids"`
	WorkspacePath string   `json:"workspace_path"`
	FilesTouched  []string `json:"files_touched"`
	Stage         string   `json:"stage"`
	Title         string   `json:"title"`
	HandoffNote   string   `json:"handoff_note"`
	Mode          string   `json:"mode"`
	Engine        string   `json:"engine"`
}

type relayAnalyzedArtifact struct {
	Path          string `json:"path"`
	Name          string `json:"name"`
	RelPath       string `json:"rel_path"`
	Size          int64  `json:"size"`
	MimeType      string `json:"mime_type"`
	Source        string `json:"source"`
	SourceLabel   string `json:"source_label"`
	ModTime       string `json:"mod_time"`
	TooLarge      bool   `json:"too_large"`
	Note          string `json:"note"`
	AIRecommended bool   `json:"ai_recommended"`
}

type relayAnalysisResult struct {
	Plan    relayArtifactPlan
	Items   []relayAnalyzedArtifact
	Skipped []relayAutoSkippedArtifact
	AuthReq assistant.AuthRequirement
	Aborted bool
	Err     error
}

type relayArtifactPlan struct {
	Summary   string                  `json:"summary"`
	Artifacts []relayArtifactPlanItem `json:"artifacts"`
}

type relayArtifactPlanItem struct {
	Path   string `json:"path"`
	Note   string `json:"note"`
	Reason string `json:"reason,omitempty"`
}

type relayAutoUploadedArtifact struct {
	ArtifactID string `json:"artifact_id,omitempty"`
	Name       string `json:"name"`
	Path       string `json:"path"`
	RelPath    string `json:"rel_path,omitempty"`
	Note       string `json:"note,omitempty"`
	Size       int64  `json:"size"`
}

type relayAutoSkippedArtifact struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type relayTurnSnippet struct {
	SessionID string
	Prompt    string
	Summary   string
}

var workspaceDeliverableExts = map[string]bool{
	".md":       true,
	".markdown": true,
	".mdx":      true,
	".pdf":      true,
	".png":      true,
	".jpg":      true,
	".jpeg":     true,
	".webp":     true,
	".gif":      true,
	".svg":      true,
	".html":     true,
	".htm":      true,
	".pptx":     true,
	".docx":     true,
	".xlsx":     true,
	".csv":      true,
	".tsv":      true,
	".txt":      true,
	".json":     true,
	".yaml":     true,
	".yml":      true,
	".sql":      true,
	".drawio":   true,
	".mmd":      true,
	".mermaid":  true,
	".puml":     true,
	".zip":      true,
	".diff":     true,
	".patch":    true,
}

var workspaceSkipDirs = map[string]bool{
	".git":              true,
	".svn":              true,
	".hg":               true,
	"node_modules":      true,
	"dist":              true,
	"build":             true,
	"out":               true,
	"target":            true,
	".next":             true,
	".nuxt":             true,
	".turbo":            true,
	".cache":            true,
	".venv":             true,
	"venv":              true,
	"__pycache__":       true,
	"vendor":            true,
	"coverage":          true,
	".idea":             true,
	".vscode":           true,
	".system_generated": true,
}

var workspaceNoiseFilenames = map[string]bool{
	"package-lock.json": true,
	"pnpm-lock.yaml":    true,
	"yarn.lock":         true,
	"composer.lock":     true,
	"cargo.lock":        true,
	"go.sum":            true,
	"tsconfig.tsbuildinfo": true,
}

func resolveRelayStageDescription(stage string) string {
	switch strings.TrimSpace(stage) {
	case "product":
		return i18n.Pick("产品规划 / 需求移交 (product)", "Product Planning / Requirements Handoff (product)")
	case "design":
		return i18n.Pick("设计出图 / 交互视觉移交 (design)", "Design / UX Visual Handoff (design)")
	case "dev":
		return i18n.Pick("开发实现 / 技术移交 (dev)", "Engineering / Technical Handoff (dev)")
	case "qa":
		return i18n.Pick("测试验收 / 质量移交 (qa)", "QA / Acceptance Handoff (qa)")
	case "ops":
		return i18n.Pick("发布运维 / 上线移交 (ops)", "Release / Ops Handoff (ops)")
	case "", "general":
		return i18n.Pick("通用协作 (general)", "General Collaboration (general)")
	default:
		return strings.TrimSpace(stage)
	}
}

func (s *Server) resolveRelayAnalyzeEngine(ctx context.Context, rawEngine string) (config.Config, assistant.MCPConfig, assistant.AssistantSettings, assistant.EngineInfo, *engineNotInstalledError) {
	cfg, mcpCfg, _, engines := s.assistant.contextBundle(ctx)
	settings := assistant.DefaultSettings()
	if s.assistant.store != nil {
		if loaded, loadErr := s.assistant.store.LoadSettings(); loadErr == nil {
			settings = loaded
		}
	}

	reqEngine := assistant.NormalizeEngineID(rawEngine)
	if reqEngine == "" {
		preferred := settings.RelayAutoAnalyzeEngine
		if preferred == "" {
			preferred = settings.DefaultEngine
		}
		reqEngine = assistant.PickDefaultEngine(engines, preferred)
	}
	engInfo, ok := findEngineInfo(engines, reqEngine)
	if !ok || !engInfo.Available {
		return cfg, mcpCfg, settings, engInfo, newEngineNotInstalledError(reqEngine, engInfo, ok)
	}
	return cfg, mcpCfg, settings, engInfo, nil
}

func (s *Server) registerRelayAnalysisRun(prefix string) (string, context.Context, context.CancelFunc) {
	jobID := assistant.NewID(prefix)
	s.assistant.mu.Lock()
	baseCtx := s.assistant.baseCtx
	s.assistant.mu.Unlock()
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(baseCtx, relayAutoArtifactsTimeout)
	s.assistant.registerRun(jobID, cancel)
	return jobID, runCtx, cancel
}

func (s *Server) handleRemoteShareAutoArtifacts(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.assistant == nil {
		writeError(w, http.StatusInternalServerError, "assistant unavailable")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}

	var req relayAutoArtifactsRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	req.ShareID = strings.TrimSpace(req.ShareID)
	if req.ShareID == "" {
		writeError(w, http.StatusBadRequest, "share_id is required")
		return
	}

	cfg, mcpCfg, settings, engInfo, engErr := s.resolveRelayAnalyzeEngine(r.Context(), req.Engine)
	if engErr != nil {
		writeEngineNotInstalledError(w, engErr)
		return
	}

	jobID, runCtx, cancel := s.registerRelayAnalysisRun("relay_art")
	go s.runRelayAutoArtifactsJob(runCtx, cancel, jobID, req, cfg, mcpCfg, settings, engInfo, rc)

	writeJSON(w, http.StatusAccepted, map[string]any{
		"ok":             true,
		"job_id":         jobID,
		"share_id":       req.ShareID,
		"engine":         engInfo.ID,
		"engine_name":    engInfo.Name,
		"hook_installed": engInfo.HookInstalled,
	})
}

func (s *Server) handleRemoteShareAutoArtifactsAbort(w http.ResponseWriter, r *http.Request) {
	s.handleRelayAnalysisAbortCommon(w, r)
}

func (s *Server) handleRelayAnalyzeArtifacts(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.assistant == nil {
		writeError(w, http.StatusInternalServerError, "assistant unavailable")
		return
	}

	var req relayAnalyzeArtifactsRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	cfg, mcpCfg, settings, engInfo, engErr := s.resolveRelayAnalyzeEngine(r.Context(), req.Engine)
	if engErr != nil {
		writeEngineNotInstalledError(w, engErr)
		return
	}

	// Remote client is optional for preview analysis (local sessions may not be synced yet).
	rc, _ := s.remoteClient()
	jobID, runCtx, cancel := s.registerRelayAnalysisRun("relay_analyze")
	go s.runRelayAnalyzeArtifactsJob(runCtx, cancel, jobID, req, cfg, mcpCfg, settings, engInfo, rc)

	writeJSON(w, http.StatusAccepted, map[string]any{
		"ok":             true,
		"job_id":         jobID,
		"engine":         engInfo.ID,
		"engine_name":    engInfo.Name,
		"hook_installed": engInfo.HookInstalled,
	})
}

func (s *Server) handleRelayAnalyzeArtifactsAbort(w http.ResponseWriter, r *http.Request) {
	s.handleRelayAnalysisAbortCommon(w, r)
}

func (s *Server) handleRelayAnalysisAbortCommon(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.assistant == nil {
		writeError(w, http.StatusInternalServerError, "assistant unavailable")
		return
	}
	var body struct {
		JobID string `json:"job_id"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	jobID := strings.TrimSpace(body.JobID)
	if jobID == "" {
		writeError(w, http.StatusBadRequest, "job_id is required")
		return
	}
	aborted := s.assistant.abortRun(jobID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "aborted": aborted})
}

func (s *Server) executeRelayArtifactAnalysis(
	runCtx context.Context,
	req relayAutoArtifactsRequest,
	cfg config.Config,
	mcpCfg assistant.MCPConfig,
	settings assistant.AssistantSettings,
	eng assistant.EngineInfo,
	rc *remote.Client,
	onProgress func(phase, message string, extra map[string]any),
) relayAnalysisResult {
	abortedErr := i18n.Pick("已取消本地 Agent 产物分析", "Local agent artifact analysis canceled")
	onProgress("collecting", i18n.Pick("正在收集本轮会话上下文与本地候选文件...", "Collecting session context and local candidate files..."), nil)
	if runCtx.Err() != nil {
		return relayAnalysisResult{Aborted: true, Err: errors.New(abortedErr)}
	}

	sessionIDs := collectUniqueSessionIDs(req.SessionID, req.SessionIDs)
	discovered := discoverSessionLocalArtifacts(runCtx, discoverSessionArtifactsOptions{
		HomeDir:       s.homeDir,
		UserHome:      s.userHome,
		Config:        cfg,
		Now:           s.now,
		SessionIDs:    sessionIDs,
		WorkspacePath: req.WorkspacePath,
		FilesTouched:  req.FilesTouched,
		RemoteClient:  rc,
	})
	if runCtx.Err() != nil {
		return relayAnalysisResult{Aborted: true, Err: errors.New(abortedErr)}
	}

	primaryWS := strings.TrimSpace(discovered.WorkspacePath)
	if primaryWS == "" {
		primaryWS = strings.TrimSpace(req.WorkspacePath)
	}
	if primaryWS != "" {
		primaryWS = filepath.Clean(primaryWS)
	}

	candidates := mergeRecentWorkspaceDeliverables(runCtx, discovered.Items, primaryWS, s.now())
	if runCtx.Err() != nil {
		return relayAnalysisResult{Aborted: true, Err: errors.New(abortedErr)}
	}
	turns := fetchSessionTurnSnippets(runCtx, rc, sessionIDs)
	if len(turns) == 0 && len(sessionIDs) > 0 && runCtx.Err() == nil {
		turns = collectLocalSessionTurnSnippets(runCtx, s.homeDir, s.userHome, cfg, s.now, sessionIDs)
	}

	if runCtx.Err() != nil {
		return relayAnalysisResult{Aborted: true, Err: errors.New(abortedErr)}
	}

	onProgress("analyzing", i18n.Pickf("正在调用本地 %s 分析本轮移交产物...", "Analyzing handoff deliverables with local %s...", eng.Name), map[string]any{
		"candidate_count": len(candidates),
	})

	prompt := buildRelayArtifactAnalysisPrompt(req, primaryWS, turns, candidates)
	workDir := primaryWS
	if workDir != "" {
		if info, err := os.Stat(workDir); err != nil || !info.IsDir() {
			workDir = ""
		}
	}
	if workDir == "" {
		workDir = assistant.AssistantWorkspaceDir(s.homeDir)
	}

	var toolMu sync.Mutex
	var toolList []assistant.ToolEvent
	res, runErr := s.assistant.runner.Run(runCtx, assistant.RunRequest{
		Engine:       eng.ID,
		BinaryPath:   eng.BinaryPath,
		Prompt:       prompt,
		Permission:   assistant.ModeReadOnly,
		IsScheduled:  false,
		WorkspaceDir: workDir,
		UserHome:     s.userHome,
		HomeDir:      s.homeDir,
		MCP:          mcpCfg,
		AutoSyncMCP:  settings.AutoSyncMCP,
		OnEvent: func(ev assistant.StreamEvent) {
			if ev.ToolEvent == nil {
				return
			}
			toolMu.Lock()
			toolList = appendOrUpdateTool(toolList, *ev.ToolEvent)
			toolSnapshot := append([]assistant.ToolEvent(nil), toolList...)
			toolMu.Unlock()
			label := strings.TrimSpace(ev.ToolEvent.Name)
			if label == "" {
				label = i18n.Pick("分析文件", "Inspecting file")
			}
			onProgress("analyzing", i18n.Pickf("本地 %s 正在检查：%s", "Local %s inspecting: %s", eng.Name, label), map[string]any{
				"tool_calls": toolSnapshot,
			})
		},
	})

	if errors.Is(runCtx.Err(), context.Canceled) {
		return relayAnalysisResult{Aborted: true, Err: errors.New(abortedErr)}
	}

	errStr := ""
	if runErr != nil {
		errStr = runErr.Error()
	}
	authReq := assistant.DetectAuthRequired(eng.ID, errStr, res.Content, res.Stderr)
	if authReq.Required {
		return relayAnalysisResult{AuthReq: authReq, Err: errors.New(authReq.Reason)}
	}
	if runErr != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return relayAnalysisResult{Err: errors.New(i18n.Pick("本地 Agent 产物分析超时，请稍后重试或手动选择文件上传", "Local agent artifact analysis timed out. Please retry or select files manually."))}
		}
		return relayAnalysisResult{Err: runErr}
	}

	plan, parseErr := parseRelayArtifactPlan(res.Content)
	if parseErr != nil {
		return relayAnalysisResult{Err: fmt.Errorf(i18n.Pick("未能从 %s 返回中解析出产物清单：%v", "failed to parse artifact list from %s output: %v"), eng.Name, parseErr)}
	}

	alreadySet := make(map[string]bool, len(req.AlreadyUploadedPaths))
	for _, p := range req.AlreadyUploadedPaths {
		if clean := cleanAbsKey(p); clean != "" {
			alreadySet[clean] = true
		}
	}
	candidateByKey := make(map[string]LocalArtifactCandidate, len(candidates))
	for _, c := range candidates {
		if k := cleanAbsKey(c.Path); k != "" {
			candidateByKey[k] = c
		}
	}

	var items []relayAnalyzedArtifact
	var skipped []relayAutoSkippedArtifact
	seenUpload := make(map[string]bool)

	for _, item := range plan.Artifacts {
		if len(items) >= maxAutoRelayArtifacts {
			skipped = append(skipped, relayAutoSkippedArtifact{
				Path:   item.Path,
				Reason: i18n.Pickf("超过单轮自动识别数量上限（%d 个）", "Exceeded per-round auto-selection limit (%d files)", maxAutoRelayArtifacts),
			})
			continue
		}
		resolvedPath, relPath, skipReason := resolveAndValidateRelayArtifactPath(item.Path, primaryWS, candidates, s.homeDir)
		if skipReason != "" {
			skipped = append(skipped, relayAutoSkippedArtifact{Path: item.Path, Reason: skipReason})
			continue
		}
		key := cleanAbsKey(resolvedPath)
		if alreadySet[key] || seenUpload[key] {
			skipped = append(skipped, relayAutoSkippedArtifact{Path: resolvedPath, Reason: i18n.Pick("已上传或重复文件", "Already uploaded or duplicate file")})
			continue
		}
		seenUpload[key] = true
		note := strings.TrimSpace(item.Note)
		if note == "" {
			note = strings.TrimSpace(item.Reason)
		}
		if note == "" {
			note = i18n.Pickf("由本地 %s 自动识别为本轮交付产物", "Auto-identified as a deliverable by local %s", eng.Name)
		}
		note = truncateRunes(note, 200)

		var size int64
		var modTime string
		source := "agent_discovered"
		sourceLabel := i18n.Pick("AI 发现产物", "AI Discovered")
		mimeType := detectArtifactMimeType(resolvedPath)
		if cand, ok := candidateByKey[key]; ok {
			size = cand.Size
			modTime = cand.ModTime
			if cand.Source != "" {
				source = cand.Source
			}
			if cand.SourceLabel != "" {
				sourceLabel = cand.SourceLabel
			}
			if cand.MimeType != "" {
				mimeType = cand.MimeType
			}
		} else if info, err := os.Stat(resolvedPath); err == nil {
			size = info.Size()
			modTime = info.ModTime().UTC().Format(time.RFC3339)
		}

		items = append(items, relayAnalyzedArtifact{
			Path:          resolvedPath,
			Name:          filepath.Base(resolvedPath),
			RelPath:       relPath,
			Size:          size,
			MimeType:      mimeType,
			Source:        source,
			SourceLabel:   sourceLabel,
			ModTime:       modTime,
			TooLarge:      false,
			Note:          note,
			AIRecommended: true,
		})
	}

	return relayAnalysisResult{
		Plan:    plan,
		Items:   items,
		Skipped: skipped,
	}
}

func (s *Server) runRelayAnalyzeArtifactsJob(
	runCtx context.Context,
	cancel context.CancelFunc,
	jobID string,
	req relayAnalyzeArtifactsRequest,
	cfg config.Config,
	mcpCfg assistant.MCPConfig,
	settings assistant.AssistantSettings,
	eng assistant.EngineInfo,
	rc *remote.Client,
) {
	defer cancel()
	defer s.assistant.unregisterRun(jobID)

	started := time.Now()
	broadcastProgress := func(phase, message string, extra map[string]any) {
		payload := map[string]any{
			"job_id":      jobID,
			"engine":      eng.ID,
			"engine_name": eng.Name,
			"phase":       phase,
			"message":     message,
		}
		for k, v := range extra {
			payload[k] = v
		}
		s.Broadcast("relay_analyze_progress", payload)
	}
	broadcastDone := func(status string, extra map[string]any) {
		payload := map[string]any{
			"job_id":      jobID,
			"engine":      eng.ID,
			"engine_name": eng.Name,
			"status":      status,
			"duration_ms": time.Since(started).Milliseconds(),
		}
		for k, v := range extra {
			payload[k] = v
		}
		s.Broadcast("relay_analyze_done", payload)
	}

	analysis := s.executeRelayArtifactAnalysis(runCtx, relayAutoArtifactsRequest{
		SessionID:     req.SessionID,
		SessionIDs:    req.SessionIDs,
		WorkspacePath: req.WorkspacePath,
		FilesTouched:  req.FilesTouched,
		Stage:         req.Stage,
		Title:         req.Title,
		HandoffNote:   req.HandoffNote,
		Mode:          req.Mode,
		Engine:        req.Engine,
	}, cfg, mcpCfg, settings, eng, rc, broadcastProgress)

	if analysis.Aborted {
		broadcastDone("aborted", map[string]any{"error": analysis.Err.Error()})
		return
	}
	if analysis.AuthReq.Required {
		broadcastDone("error", map[string]any{
			"error":         analysis.AuthReq.Reason,
			"auth_required": true,
			"login_cmd":     analysis.AuthReq.LoginCmd,
			"login_url":     analysis.AuthReq.LoginURL,
		})
		return
	}
	if analysis.Err != nil {
		broadcastDone("error", map[string]any{"error": analysis.Err.Error()})
		return
	}

	recommended := analysis.Items
	if recommended == nil {
		recommended = []relayAnalyzedArtifact{}
	}
	broadcastDone("done", map[string]any{
		"summary":           analysis.Plan.Summary,
		"recommended":       recommended,
		"recommended_count": len(recommended),
		"skipped":           analysis.Skipped,
	})
}

func (s *Server) runRelayAutoArtifactsJob(
	runCtx context.Context,
	cancel context.CancelFunc,
	jobID string,
	req relayAutoArtifactsRequest,
	cfg config.Config,
	mcpCfg assistant.MCPConfig,
	settings assistant.AssistantSettings,
	eng assistant.EngineInfo,
	rc *remote.Client,
) {
	defer cancel()
	defer s.assistant.unregisterRun(jobID)

	started := time.Now()
	broadcastProgress := func(phase, message string, extra map[string]any) {
		payload := map[string]any{
			"job_id":      jobID,
			"share_id":    req.ShareID,
			"engine":      eng.ID,
			"engine_name": eng.Name,
			"phase":       phase,
			"message":     message,
		}
		for k, v := range extra {
			payload[k] = v
		}
		s.Broadcast("relay_artifacts_progress", payload)
	}
	broadcastDone := func(status string, extra map[string]any) {
		payload := map[string]any{
			"job_id":      jobID,
			"share_id":    req.ShareID,
			"engine":      eng.ID,
			"engine_name": eng.Name,
			"status":      status,
			"duration_ms": time.Since(started).Milliseconds(),
		}
		for k, v := range extra {
			payload[k] = v
		}
		s.Broadcast("relay_artifacts_done", payload)
	}

	analysis := s.executeRelayArtifactAnalysis(runCtx, req, cfg, mcpCfg, settings, eng, rc, broadcastProgress)
	if analysis.Aborted {
		broadcastDone("aborted", map[string]any{"error": analysis.Err.Error()})
		return
	}
	if analysis.AuthReq.Required {
		broadcastDone("error", map[string]any{
			"error":         analysis.AuthReq.Reason,
			"auth_required": true,
			"login_cmd":     analysis.AuthReq.LoginCmd,
			"login_url":     analysis.AuthReq.LoginURL,
		})
		return
	}
	if analysis.Err != nil {
		broadcastDone("error", map[string]any{"error": analysis.Err.Error()})
		return
	}

	toUpload := analysis.Items
	skipped := analysis.Skipped

	if len(toUpload) == 0 {
		broadcastDone("done", map[string]any{
			"summary":        analysis.Plan.Summary,
			"uploaded":       []relayAutoUploadedArtifact{},
			"uploaded_count": 0,
			"skipped":        skipped,
		})
		return
	}

	uploaded := make([]relayAutoUploadedArtifact, 0, len(toUpload))
	var uploadErrors []string
	latestPrompt := ""
	stage := strings.TrimSpace(req.Stage)
	if stage == "" {
		stage = "general"
	}

	for i, item := range toUpload {
		if runCtx.Err() != nil {
			broadcastDone("aborted", map[string]any{
				"summary":        analysis.Plan.Summary,
				"uploaded":       uploaded,
				"uploaded_count": len(uploaded),
				"skipped":        skipped,
				"error":          i18n.Pick("上传过程已取消", "Upload canceled"),
			})
			return
		}
		broadcastProgress("uploading", i18n.Pickf("正在上传产物 (%d/%d)：%s", "Uploading artifact (%d/%d): %s", i+1, len(toUpload), item.Name), map[string]any{
			"uploaded_index": i + 1,
			"total_selected": len(toUpload),
			"current_file":   item.Name,
		})

		f, info, cleanPath, statusCode, msg := openValidatedArtifactFile(item.Path)
		if statusCode != 0 {
			skipped = append(skipped, relayAutoSkippedArtifact{Path: item.Path, Reason: msg})
			continue
		}
		upRes, upErr := rc.UploadShareArtifactDetailed(runCtx, req.ShareID, f, remote.UploadArtifactMeta{
			FileName:    item.Name,
			MimeType:    detectArtifactMimeType(cleanPath),
			ContentSize: info.Size(),
			Stage:       stage,
			Note:        item.Note,
		})
		_ = f.Close()
		if upErr != nil {
			uploadErrors = append(uploadErrors, fmt.Sprintf("%s: %v", item.Name, upErr))
			continue
		}
		artID := ""
		if upRes != nil {
			artID = upRes.Artifact.ID
			if strings.TrimSpace(upRes.MCPPrompt) != "" {
				latestPrompt = enrichShareMCPPrompt(upRes.MCPPrompt, rc.ServerURL, rc.APIKey, false)
			}
		}
		uploaded = append(uploaded, relayAutoUploadedArtifact{
			ArtifactID: artID,
			Name:       item.Name,
			Path:       cleanPath,
			RelPath:    item.RelPath,
			Note:       item.Note,
			Size:       info.Size(),
		})
	}

	doneExtra := map[string]any{
		"summary":        analysis.Plan.Summary,
		"uploaded":       uploaded,
		"uploaded_count": len(uploaded),
		"skipped":        skipped,
		"upload_errors":  uploadErrors,
	}
	if latestPrompt != "" {
		doneExtra["mcp_prompt"] = latestPrompt
	}
	if len(uploaded) == 0 && len(uploadErrors) > 0 {
		doneExtra["error"] = i18n.Pick("产物上传失败: ", "Artifact upload failed: ") + uploadErrors[0]
		broadcastDone("error", doneExtra)
		return
	}
	broadcastDone("done", doneExtra)
}

type resolvedRelayArtifact struct {
	Path    string
	RelPath string
	Name    string
	Note    string
}

func collectUniqueSessionIDs(primary string, list []string) []string {
	seen := make(map[string]bool)
	out := make([]string, 0, len(list)+1)
	if p := strings.TrimSpace(primary); p != "" {
		out = appendUniqueOrdered(out, seen, p)
	}
	for _, s := range list {
		out = appendUniqueOrdered(out, seen, s)
	}
	return out
}

func fetchSessionTurnSnippets(ctx context.Context, rc *remote.Client, sessionIDs []string) []relayTurnSnippet {
	if rc == nil || len(sessionIDs) == 0 {
		return nil
	}
	var out []relayTurnSnippet
	maxSessions := 3
	if len(sessionIDs) < maxSessions {
		maxSessions = len(sessionIDs)
	}
	for _, sid := range sessionIDs[:maxSessions] {
		if ctx != nil && ctx.Err() != nil {
			break
		}
		if len(out) >= maxAutoRelayPromptTurnsTotal {
			break
		}
		shortCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		det, err := rc.GetSessionDetail(shortCtx, sid, maxAutoRelayTurnsPerSession)
		cancel()
		if err != nil || det == nil {
			continue
		}
		events := det.Events
		if len(events) > maxAutoRelayTurnsPerSession {
			events = events[len(events)-maxAutoRelayTurnsPerSession:]
		}
		for _, ev := range events {
			if len(out) >= maxAutoRelayPromptTurnsTotal {
				break
			}
			prompt := truncateRunes(strings.TrimSpace(ev.Prompt), 240)
			summary := strings.TrimSpace(ev.WorkSummary)
			if summary == "" {
				summary = strings.TrimSpace(ev.ResponseSummary)
			}
			summary = truncateRunes(summary, 320)
			if prompt == "" && summary == "" {
				continue
			}
			out = append(out, relayTurnSnippet{
				SessionID: sid,
				Prompt:    prompt,
				Summary:   summary,
			})
		}
	}
	return out
}

func collectLocalSessionTurnSnippets(
	ctx context.Context,
	homeDir string,
	userHome string,
	cfg config.Config,
	now func() time.Time,
	sessionIDs []string,
) []relayTurnSnippet {
	if len(sessionIDs) == 0 || (ctx != nil && ctx.Err() != nil) {
		return nil
	}
	sessionSet := make(map[string]bool, len(sessionIDs))
	for _, sid := range sessionIDs {
		if clean := strings.TrimSpace(sid); clean != "" {
			sessionSet[clean] = true
		}
	}
	if len(sessionSet) == 0 {
		return nil
	}
	scanOpts := syncer.ScanOptions{
		HomeDir:  homeDir,
		UserHome: userHome,
		Config:   cfg,
		Days:     3650,
		Now:      now,
	}
	scanRes, err := syncer.ScanLocalSessions(scanOpts)
	if err != nil {
		return nil
	}
	var out []relayTurnSnippet
	matchedCount := 0
	for _, item := range scanRes.Sessions {
		if ctx != nil && ctx.Err() != nil {
			break
		}
		if !sessionSet[item.SessionID] {
			continue
		}
		matchedCount++
		if matchedCount > 3 || len(out) >= maxAutoRelayPromptTurnsTotal {
			break
		}
		addedFromPreview := false
		if preview, err := syncer.PreviewLocalSession(scanOpts, item.SessionKey, nil); err == nil && preview != nil {
			turns := preview.Turns
			if len(turns) > maxAutoRelayTurnsPerSession {
				turns = turns[len(turns)-maxAutoRelayTurnsPerSession:]
			}
			for _, ev := range turns {
				if len(out) >= maxAutoRelayPromptTurnsTotal {
					break
				}
				prompt := truncateRunes(strings.TrimSpace(ev.Prompt), 240)
				summary := strings.TrimSpace(ev.WorkSummary)
				if summary == "" {
					summary = strings.TrimSpace(ev.ResponseSummary)
				}
				summary = truncateRunes(summary, 320)
				if prompt == "" && summary == "" {
					continue
				}
				out = append(out, relayTurnSnippet{
					SessionID: item.SessionID,
					Prompt:    prompt,
					Summary:   summary,
				})
				addedFromPreview = true
			}
		}
		if !addedFromPreview {
			prompt := truncateRunes(strings.TrimSpace(item.FirstPrompt), 240)
			summary := truncateRunes(strings.TrimSpace(item.LatestSummary), 320)
			if prompt != "" || summary != "" {
				out = append(out, relayTurnSnippet{
					SessionID: item.SessionID,
					Prompt:    prompt,
					Summary:   summary,
				})
			}
		}
	}
	return out
}

func mergeRecentWorkspaceDeliverables(ctx context.Context, existing []LocalArtifactCandidate, workspacePath string, now time.Time) []LocalArtifactCandidate {
	byPath := make(map[string]LocalArtifactCandidate, len(existing)+maxAutoRelayWorkspaceScanFiles)
	for _, item := range existing {
		if isSensitiveOrForbiddenArtifactPath(item.Path, "") {
			continue
		}
		byPath[filepath.Clean(item.Path)] = item
	}

	ws := strings.TrimSpace(workspacePath)
	if ws != "" && (ctx == nil || ctx.Err() == nil) {
		if st, err := os.Stat(ws); err == nil && st.IsDir() {
			cutoff := now.Add(-14 * 24 * time.Hour)
			var wsExtras []LocalArtifactCandidate
			const maxDepth = 4
			_ = filepath.WalkDir(ws, func(p string, d fs.DirEntry, walkErr error) error {
				if ctx != nil && ctx.Err() != nil {
					return ctx.Err()
				}
				if walkErr != nil {
					return nil
				}
				if p == ws {
					return nil
				}
				rel, err := filepath.Rel(ws, p)
				if err != nil {
					return nil
				}
				relSlash := filepath.ToSlash(rel)
				depth := strings.Count(relSlash, "/") + 1
				name := d.Name()
				lowerName := strings.ToLower(name)

				if d.IsDir() {
					if workspaceSkipDirs[lowerName] || strings.HasPrefix(name, ".") || depth >= maxDepth {
						return filepath.SkipDir
					}
					return nil
				}
				if depth > maxDepth || !d.Type().IsRegular() || strings.HasPrefix(name, ".") || workspaceNoiseFilenames[lowerName] {
					return nil
				}
				ext := strings.ToLower(filepath.Ext(name))
				if !workspaceDeliverableExts[ext] {
					return nil
				}
				cleanPath := filepath.Clean(p)
				if _, exists := byPath[cleanPath]; exists {
					return nil
				}
				if isSensitiveOrForbiddenArtifactPath(cleanPath, "") {
					return nil
				}
				info, err := d.Info()
				if err != nil || info.Size() <= 0 || info.Size() > maxLocalArtifactBytes {
					return nil
				}
				if info.ModTime().Before(cutoff) {
					return nil
				}
				wsExtras = append(wsExtras, LocalArtifactCandidate{
					Path:        cleanPath,
					Name:        name,
					RelPath:     relSlash,
					Size:        info.Size(),
					MimeType:    detectArtifactMimeType(cleanPath),
					Source:      "workspace_recent",
					SourceLabel: i18n.Pick("工作区近期文档/产物", "Recent Workspace Doc/Artifact"),
					ModTime:     info.ModTime().UTC().Format(time.RFC3339),
					TooLarge:    false,
					modTimeUnix: info.ModTime().UnixNano(),
				})
				return nil
			})
			sort.Slice(wsExtras, func(i, j int) bool {
				if wsExtras[i].modTimeUnix != wsExtras[j].modTimeUnix {
					return wsExtras[i].modTimeUnix > wsExtras[j].modTimeUnix
				}
				return wsExtras[i].Path < wsExtras[j].Path
			})
			if len(wsExtras) > maxAutoRelayWorkspaceScanFiles {
				wsExtras = wsExtras[:maxAutoRelayWorkspaceScanFiles]
			}
			for _, ex := range wsExtras {
				byPath[ex.Path] = ex
			}
		}
	}

	out := make([]LocalArtifactCandidate, 0, len(byPath))
	for _, item := range byPath {
		if item.TooLarge {
			continue
		}
		out = append(out, item)
	}
	sourceRank := func(src string) int {
		switch src {
		case "session_artifact":
			return 0
		case "touched_file":
			return 1
		default:
			return 2
		}
	}
	sort.Slice(out, func(i, j int) bool {
		ri, rj := sourceRank(out[i].Source), sourceRank(out[j].Source)
		if ri != rj {
			return ri < rj
		}
		if out[i].modTimeUnix != out[j].modTimeUnix {
			return out[i].modTimeUnix > out[j].modTimeUnix
		}
		return out[i].Path < out[j].Path
	})
	if len(out) > maxAutoRelayPromptCandidates {
		out = out[:maxAutoRelayPromptCandidates]
	}
	return out
}

func buildRelayArtifactAnalysisPrompt(
	req relayAutoArtifactsRequest,
	workspacePath string,
	turns []relayTurnSnippet,
	candidates []LocalArtifactCandidate,
) string {
	var b strings.Builder
	stageDesc := resolveRelayStageDescription(req.Stage)

	if i18n.IsEnglish() {
		b.WriteString("You are executing the 'Auto-Identify Round Deliverables' task for AgentFlow team relay (READ-ONLY analysis mode; do not modify any local files).\n")
		b.WriteString("Based on the relay metadata, session context, and local candidate files, identify which local files are key deliverables that should be uploaded for the downstream teammate.\n\n")

		b.WriteString("## Relay Info\n")
		b.WriteString("- Handoff Stage: " + stageDesc + "\n")
		if t := strings.TrimSpace(req.Title); t != "" {
			b.WriteString("- Relay Title: " + t + "\n")
		}
		if note := strings.TrimSpace(req.HandoffNote); note != "" {
			b.WriteString("- Handoff Note: " + note + "\n")
		}
		if workspacePath != "" {
			b.WriteString("- Workspace Path: " + workspacePath + "\n")
		}
		if len(req.AlreadyUploadedPaths) > 0 {
			b.WriteString("- Already Uploaded (skip): " + strings.Join(req.AlreadyUploadedPaths, ", ") + "\n")
		}

		if len(turns) > 0 {
			b.WriteString("\n## Related Session Summary (Recent Turns)\n")
			for idx, turn := range turns {
				fmt.Fprintf(&b, "%d. ", idx+1)
				if turn.Prompt != "" {
					b.WriteString("User: " + turn.Prompt)
				}
				if turn.Summary != "" {
					if turn.Prompt != "" {
						b.WriteString(" | ")
					}
					b.WriteString("Progress/Reply: " + turn.Summary)
				}
				b.WriteString("\n")
			}
		}

		b.WriteString("\n## Local Candidate Files\n")
		if len(candidates) == 0 {
			b.WriteString("(No candidate files found automatically; if a workspace path is provided, you may inspect read-only to find key newly created deliverables.)\n")
		} else {
			for idx, c := range candidates {
				fmt.Fprintf(
					&b,
					"%d. [%s] %s | Abs Path: %s | Size: %d bytes | Modified: %s\n",
					idx+1,
					c.SourceLabel,
					c.RelPath,
					c.Path,
					c.Size,
					c.ModTime,
				)
			}
		}

		b.WriteString(`
## Selection Principles (Important)
1. Focus on high-value handoff deliverables rather than scattered source file edits.
2. Prioritize files directly matching the handoff stage, title, note, or session outcome (PRDs, design specs, diagrams, screenshots, architecture docs, API specs, test reports, release notes, etc.).
3. NEVER select sensitive or noisy files: .env, keys/certs (.pem/.key), credential configs, .git, node_modules, lockfiles (package-lock.json/go.sum), build artifacts.
4. Select at most 10 key files ordered by importance. If this session only has routine discussion with no standalone deliverables, return an empty array "artifacts": [].
5. If read-only workspace inspection reveals key newly created deliverables absent from the candidate list, include their real absolute paths.
6. Write a concise note (15-40 words) for each selected file explaining its purpose in this handoff.

## Output Format
At the end of your reply, output ONLY one valid JSON code block (no comments or extra fields):
` + "```json" + `
{
  "summary": "One-sentence summary of deliverables identified in this round",
  "artifacts": [
    {
      "path": "/existing/absolute/path/to/local/file",
      "note": "Brief description of this file's role in the handoff"
    }
  ]
}
` + "```" + "\n")
		return b.String()
	}

	b.WriteString("你正在执行 AgentFlow 团队流转（接力）的「本轮移交产物自动识别」任务（只读分析模式，请勿修改任何本地文件）。\n")
	b.WriteString("请结合本轮流转信息、会话上下文和本地候选文件，判断哪些本地文件属于「本轮真正需要随流转移交给下游同事的关键交付产物」。\n\n")

	b.WriteString("## 本轮流转信息\n")
	b.WriteString("- 交接阶段：" + stageDesc + "\n")
	if t := strings.TrimSpace(req.Title); t != "" {
		b.WriteString("- 流转标题：" + t + "\n")
	}
	if note := strings.TrimSpace(req.HandoffNote); note != "" {
		b.WriteString("- 交接说明：" + note + "\n")
	}
	if workspacePath != "" {
		b.WriteString("- 工作区路径：" + workspacePath + "\n")
	}
	if len(req.AlreadyUploadedPaths) > 0 {
		b.WriteString("- 用户已手动上传的文件（无需重复选择）：" + strings.Join(req.AlreadyUploadedPaths, ", ") + "\n")
	}

	if len(turns) > 0 {
		b.WriteString("\n## 本轮关联会话摘要（近期对话）\n")
		for idx, turn := range turns {
			fmt.Fprintf(&b, "%d. ", idx+1)
			if turn.Prompt != "" {
				b.WriteString("用户：" + turn.Prompt)
			}
			if turn.Summary != "" {
				if turn.Prompt != "" {
					b.WriteString(" | ")
				}
				b.WriteString("进展/回复：" + turn.Summary)
			}
			b.WriteString("\n")
		}
	}

	b.WriteString("\n## 本地候选文件清单\n")
	if len(candidates) == 0 {
		b.WriteString("（未自动扫到候选文件；如有工作区路径，可在只读范围内检查本轮实际生成的重要交付文件。）\n")
	} else {
		for idx, c := range candidates {
			fmt.Fprintf(
				&b,
				"%d. [%s] %s | 绝对路径: %s | 大小: %d bytes | 修改时间: %s\n",
				idx+1,
				c.SourceLabel,
				c.RelPath,
				c.Path,
				c.Size,
				c.ModTime,
			)
		}
	}

	b.WriteString(`
## 挑选原则（非常重要）
1. 聚焦「本轮移交的高价值交付产物」，不要把所有改过的零散源码文件都选上。
2. 优先选择与当前交接阶段、标题、说明或会话结论直接相关的交付物，例如：
   - 产品/设计阶段：PRD、需求文档、方案评审、原型图、设计稿、截图、流程图、演示文稿（.md / .pdf / .png / .svg / .html / .pptx / .docx 等）
   - 开发/测试/运维阶段：架构/设计文档、接口规范、数据库迁移脚本、测试报告、验收清单、排查结论文档、变更说明或交接说明明确提到的关键文件
3. 严禁选择任何敏感或噪音文件：.env、密钥/证书（.pem/.key）、凭证配置、.git、node_modules、锁文件（package-lock.json/go.sum 等）、构建产物目录。
4. 最多挑选 10 个最关键的文件，按重要程度从高到低排序；若本轮确实没有值得作为独立附件上传的交付产物（例如仅有常规对话讨论且无明确交付文档），请返回空数组 "artifacts": []。
5. 如果你在只读检查工作区时发现本轮新生成但未出现在候选清单中的关键交付文件，也可以填写入其真实绝对路径。
6. 为每个选中的文件写一句简短中文 note（15-40 字），说明它在本轮移交中的作用。

## 输出格式要求
请在回复末尾输出且仅输出一个合法的 JSON 代码块（不要包含注释或多余字段）：
` + "```json" + `
{
  "summary": "一句话总结本轮识别出的交付产物情况",
  "artifacts": [
    {
      "path": "/真实存在的本地文件绝对路径",
      "note": "简短说明该文件在本轮流转中的用途"
    }
  ]
}
` + "```" + "\n")

	return b.String()
}

func parseRelayArtifactPlan(raw string) (relayArtifactPlan, error) {
	text := strings.TrimSpace(raw)
	if text == "" {
		return relayArtifactPlan{}, errors.New("empty agent output")
	}

	var ordered []string
	fenced := extractFencedJSONBlocks(text)
	for i := len(fenced) - 1; i >= 0; i-- {
		ordered = append(ordered, fenced[i])
	}
	if obj := extractLastBalancedJSON(text, '{', '}'); obj != "" {
		ordered = append(ordered, obj)
	}
	if arr := extractLastBalancedJSON(text, '[', ']'); arr != "" {
		ordered = append(ordered, arr)
	}

	var lastErr error
	for _, chunk := range ordered {
		chunk = strings.TrimSpace(chunk)
		if chunk == "" {
			continue
		}
		var plan relayArtifactPlan
		if err := json.Unmarshal([]byte(chunk), &plan); err == nil {
			if plan.Artifacts != nil || strings.TrimSpace(plan.Summary) != "" {
				return plan, nil
			}
		} else {
			lastErr = err
		}
		var arr []relayArtifactPlanItem
		if err := json.Unmarshal([]byte(chunk), &arr); err == nil {
			return relayArtifactPlan{Artifacts: arr}, nil
		}
	}
	if lastErr != nil {
		return relayArtifactPlan{}, lastErr
	}
	return relayArtifactPlan{}, errors.New("no valid JSON artifact plan found in agent output")
}

func extractFencedJSONBlocks(text string) []string {
	var blocks []string
	search := text
	for {
		start := strings.Index(search, "```")
		if start < 0 {
			break
		}
		rest := search[start+3:]
		nl := strings.IndexByte(rest, '\n')
		if nl < 0 {
			break
		}
		lang := strings.ToLower(strings.TrimSpace(rest[:nl]))
		body := rest[nl+1:]
		end := strings.Index(body, "```")
		if end < 0 {
			break
		}
		if lang == "" || lang == "json" || lang == "jsonc" {
			blocks = append(blocks, strings.TrimSpace(body[:end]))
		}
		search = body[end+3:]
	}
	return blocks
}

func extractLastBalancedJSON(text string, openCh, closeCh byte) string {
	endIdx := strings.LastIndexByte(text, closeCh)
	for endIdx >= 0 {
		depth := 0
		inString := false
		escaped := false
		startIdx := -1
		for i := 0; i <= endIdx; i++ {
			c := text[i]
			if inString {
				if escaped {
					escaped = false
					continue
				}
				if c == '\\' {
					escaped = true
					continue
				}
				if c == '"' {
					inString = false
				}
				continue
			}
			if c == '"' {
				inString = true
				continue
			}
			if c == openCh {
				if depth == 0 {
					startIdx = i
				}
				depth++
			} else if c == closeCh {
				depth--
				if depth == 0 && i == endIdx && startIdx >= 0 {
					return text[startIdx : endIdx+1]
				}
				if depth < 0 {
					depth = 0
					startIdx = -1
				}
			}
		}
		endIdx = strings.LastIndexByte(text[:endIdx], closeCh)
	}
	return ""
}

func isSensitiveOrForbiddenArtifactPath(rawPath, homeDir string) bool {
	norm := strings.ToLower(filepath.ToSlash(filepath.Clean(strings.TrimSpace(rawPath))))
	if norm == "" || norm == "." {
		return true
	}

	if home := strings.TrimSpace(homeDir); home != "" {
		homeNorm := strings.ToLower(filepath.ToSlash(filepath.Clean(home)))
		if norm == homeNorm || strings.HasPrefix(norm, homeNorm+"/") {
			return true
		}
	}

	base := filepath.Base(norm)
	if base == ".env" || strings.HasPrefix(base, ".env.") || strings.HasSuffix(base, ".env") {
		if base != ".env.example" && base != ".env.sample" && base != ".env.template" {
			return true
		}
	}
	switch base {
	case "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "authorized_keys", "known_hosts",
		".npmrc", ".netrc", ".pypirc", ".dockercfg", "credentials", "credentials.json",
		"secrets.json", "secrets.yaml", "secrets.yml", ".git-credentials":
		return true
	}
	ext := strings.ToLower(filepath.Ext(base))
	switch ext {
	case ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx":
		return true
	}
	for _, seg := range strings.Split(norm, "/") {
		switch seg {
		case ".git", "node_modules", ".ssh", ".aws", ".gnupg", ".kube", ".model-reporter", ".system_generated":
			return true
		}
	}
	return false
}

func resolveAndValidateRelayArtifactPath(
	rawPath string,
	workspacePath string,
	candidates []LocalArtifactCandidate,
	homeDir string,
) (resolvedAbs string, relPath string, skipReason string) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", "", i18n.Pick("路径为空", "Path is empty")
	}

	var resolved string
	if filepath.IsAbs(trimmed) {
		resolved = filepath.Clean(trimmed)
	} else {
		// Try matching against candidate rel_path or basename first.
		normTrim := strings.TrimPrefix(filepath.ToSlash(trimmed), "./")
		for _, c := range candidates {
			if strings.EqualFold(filepath.ToSlash(c.RelPath), normTrim) || strings.EqualFold(c.Name, trimmed) {
				resolved = filepath.Clean(c.Path)
				relPath = c.RelPath
				break
			}
		}
		if resolved == "" && strings.TrimSpace(workspacePath) != "" {
			resolved = filepath.Clean(filepath.Join(workspacePath, trimmed))
		}
	}
	if resolved == "" || !filepath.IsAbs(resolved) {
		return "", "", i18n.Pick("无法解析为有效本地路径", "Cannot resolve to a valid local path")
	}
	if isSensitiveOrForbiddenArtifactPath(resolved, homeDir) {
		return "", "", i18n.Pick("已拦截敏感或受限路径", "Blocked sensitive or restricted path")
	}
	info, err := os.Stat(resolved)
	if err != nil {
		if os.IsNotExist(err) {
			return "", "", i18n.Pick("文件不存在", "File does not exist")
		}
		return "", "", err.Error()
	}
	if !info.Mode().IsRegular() {
		return "", "", i18n.Pick("非普通文件", "Not a regular file")
	}
	if info.Size() <= 0 {
		return "", "", i18n.Pick("文件为空", "File is empty")
	}
	if info.Size() > maxLocalArtifactBytes {
		return "", "", i18n.Pick("超过 50MB 大小限制", "Exceeds 50MB size limit")
	}
	if relPath == "" {
		if ws := strings.TrimSpace(workspacePath); ws != "" {
			if r, err := filepath.Rel(ws, resolved); err == nil && !strings.HasPrefix(r, "..") {
				relPath = filepath.ToSlash(r)
			}
		}
		if relPath == "" {
			relPath = filepath.Base(resolved)
		}
	}
	return resolved, relPath, ""
}

func cleanAbsKey(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(trimmed)
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}
