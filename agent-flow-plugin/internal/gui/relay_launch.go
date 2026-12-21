package gui

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"modelreporter/agent-flow/internal/assistant"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/policy"
	"modelreporter/agent-flow/internal/remote"
)

// relayLaunchFn is replaceable in tests.
var relayLaunchFn = assistant.LaunchRelayTarget

// LocalProjectResolution describes the best local directory match for a relayed share.
type LocalProjectResolution struct {
	Dir           string   `json:"dir"`
	Source        string   `json:"source"` // "policy_rule" | "workspace_path" | "none"
	Exists        bool     `json:"exists"`
	CandidateDirs []string `json:"candidate_dirs,omitempty"`
}

func isExistingDir(p string) bool {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return false
	}
	info, err := os.Stat(trimmed)
	return err == nil && info.IsDir()
}

// ResolveLocalProjectDir matches a remote relay share to a local workspace directory
// using policy ProjectRules first, then the share's original workspace path if it exists locally.
func ResolveLocalProjectDir(pol policy.Policy, projectKey, projectName, workspacePath string) LocalProjectResolution {
	cleanKey := strings.ToLower(strings.TrimSpace(projectKey))
	cleanName := strings.ToLower(strings.TrimSpace(projectName))

	candidates := make([]string, 0, len(pol.ProjectRules))
	seen := make(map[string]bool)
	var matchedRuleDir string

	for _, rule := range pol.ProjectRules {
		p := strings.TrimSpace(rule.Path)
		if p == "" || !isExistingDir(p) {
			continue
		}
		abs := filepath.Clean(p)
		key := strings.ToLower(abs)
		if !seen[key] {
			seen[key] = true
			candidates = append(candidates, abs)
		}
		if matchedRuleDir != "" {
			continue
		}
		rKey := strings.ToLower(strings.TrimSpace(rule.ProjectKey))
		rName := strings.ToLower(strings.TrimSpace(rule.ProjectName))
		base := strings.ToLower(filepath.Base(abs))
		if (cleanKey != "" && rKey == cleanKey) ||
			(cleanName != "" && (rName == cleanName || base == cleanName)) ||
			(cleanKey != "" && base == cleanKey) {
			matchedRuleDir = abs
		}
	}

	if len(candidates) > 20 {
		candidates = candidates[:20]
	}

	if matchedRuleDir != "" {
		return LocalProjectResolution{
			Dir:           matchedRuleDir,
			Source:        "policy_rule",
			Exists:        true,
			CandidateDirs: candidates,
		}
	}

	ws := strings.TrimSpace(workspacePath)
	if ws != "" && isExistingDir(ws) {
		abs := filepath.Clean(ws)
		if !seen[strings.ToLower(abs)] {
			candidates = append([]string{abs}, candidates...)
			if len(candidates) > 20 {
				candidates = candidates[:20]
			}
		}
		return LocalProjectResolution{
			Dir:           abs,
			Source:        "workspace_path",
			Exists:        true,
			CandidateDirs: candidates,
		}
	}

	return LocalProjectResolution{
		Dir:           "",
		Source:        "none",
		Exists:        false,
		CandidateDirs: candidates,
	}
}

func (s *Server) handleRelayLaunchOptions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		ShareID       string `json:"share_id"`
		ProjectKey    string `json:"project_key"`
		ProjectName   string `json:"project_name"`
		WorkspacePath string `json:"workspace_path"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	pol, _ := policy.LoadFrom(s.homeDir)
	mcpItems := s.mcpStatusDTOs(cfg, pol)
	hookItems, _ := installer.Doctor(s.installerOptions(installer.AllTargets()))

	targets := assistant.DetectRelayLaunchTargets(s.userHome, mcpItems, hookItems)
	proj := ResolveLocalProjectDir(pol, body.ProjectKey, body.ProjectName, body.WorkspacePath)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"targets":        targets,
		"project":        proj,
		"has_account":    strings.TrimSpace(cfg.ServerURL) != "" && strings.TrimSpace(cfg.APIKey) != "",
	})
}

func (s *Server) handleRelayLaunch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		ShareID     string `json:"share_id"`
		Title       string `json:"title"`
		Agent       string `json:"agent"`
		Mode        string `json:"mode"`
		ProjectDir  string `json:"project_dir"`
		MCPPrompt   string `json:"mcp_prompt"`
		AckOnLaunch bool   `json:"ack_on_launch"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	agentID := assistant.NormalizeEngineID(body.Agent)
	if !assistant.IsValidEngine(agentID) {
		writeError(w, http.StatusBadRequest, "unsupported target agent")
		return
	}

	prompt := strings.TrimSpace(body.MCPPrompt)
	title := strings.TrimSpace(body.Title)
	shareID := strings.TrimSpace(body.ShareID)

	if shareID != "" && (prompt == "" || title == "") {
		if rc, err := s.remoteClient(); err == nil {
			inc := false
			rec := false
			if detail, dErr := rc.GetShareDetail(r.Context(), shareID, remote.GetShareDetailOptions{
				IncludeEvents: &inc,
				RecordView:    &rec,
			}); dErr == nil && detail != nil {
				if prompt == "" {
					raw := detail.MCPPrompt
					if raw == "" {
						raw = detail.Share.MCPPrompt
					}
					prompt = enrichShareMCPPrompt(raw, rc.ServerURL, rc.APIKey, detail.Share.IsRecipient)
				}
				if title == "" {
					title = detail.Share.Title
				}
			}
		}
	}

	res, err := relayLaunchFn(r.Context(), assistant.RelayLaunchRequest{
		Agent:      agentID,
		Mode:       body.Mode,
		ProjectDir: body.ProjectDir,
		Prompt:     prompt,
		ShareID:    shareID,
		Title:      title,
		UserHome:   s.userHome,
		HomeDir:    s.homeDir,
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	acked := false
	if body.AckOnLaunch && shareID != "" {
		if rc, rcErr := s.remoteClient(); rcErr == nil {
			if _, ackErr := rc.AckShare(context.Background(), shareID, remote.AckShareRequest{
				Status: "acknowledged",
			}); ackErr == nil {
				acked = true
			}
		}
	}

	cfg, _ := config.LoadFrom(s.homeDir)
	pol, _ := policy.LoadFrom(s.homeDir)
	mcpConfigured := false
	mcpStatus := installer.MCPStatusNotInstalled
	for _, it := range s.mcpStatusDTOs(cfg, pol) {
		if assistant.NormalizeEngineID(string(it.Target)) == agentID {
			mcpStatus = it.Status
			mcpConfigured = it.Status == installer.MCPStatusConfigured
			break
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"agent":           res.Agent,
		"agent_name":      res.AgentName,
		"mode":            res.Mode,
		"launcher":        res.Launcher,
		"project_dir":     res.ProjectDir,
		"prompt_file":     res.PromptFile,
		"prompt_injected": res.PromptInjected,
		"mcp_configured":  mcpConfigured,
		"mcp_status":      mcpStatus,
		"acked":           acked,
		"mcp_prompt":      prompt,
	})
}
