package assistant

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
)

const agentFlowMCPServerName = "agentflow"

// BuildMCPConfig builds the AgentFlow MCP server settings from client config.
func BuildMCPConfig(cfg config.Config) MCPConfig {
	base := strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	if base == "" {
		return MCPConfig{}
	}
	return MCPConfig{
		ServerURL:  base,
		Endpoint:   base + "/mcp",
		APIKey:     strings.TrimSpace(cfg.APIKey),
		Configured: true,
	}
}

// WriteTempMCPConfigFile writes a 0600 temporary MCP JSON file for CLIs supporting --mcp-config.
func WriteTempMCPConfigFile(mcpCfg MCPConfig) (string, func(), error) {
	if !mcpCfg.Configured || mcpCfg.Endpoint == "" {
		return "", func() {}, errors.New(i18n.Pick("AgentFlow 服务端地址未配置", "AgentFlow server URL is not configured"))
	}

	entry := map[string]any{
		"type": "http",
		"url":  mcpCfg.Endpoint,
	}
	if mcpCfg.APIKey != "" {
		entry["headers"] = map[string]string{
			"Authorization": "Bearer " + mcpCfg.APIKey,
		}
	}
	payload := map[string]any{
		"mcpServers": map[string]any{
			agentFlowMCPServerName: entry,
		},
	}

	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return "", func() {}, err
	}

	f, err := os.CreateTemp("", "agentflow-mcp-*.json")
	if err != nil {
		return "", func() {}, err
	}
	path := f.Name()
	cleanup := func() { _ = os.Remove(path) }

	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		cleanup()
		return "", func() {}, err
	}
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		cleanup()
		return "", func() {}, err
	}
	if err := f.Close(); err != nil {
		cleanup()
		return "", func() {}, err
	}
	return path, cleanup, nil
}

// CheckManagedMCPConfigured reports whether a managed-MCP engine already has "agentflow" configured.
func CheckManagedMCPConfigured(engine EngineID, userHome string) bool {
	if strings.TrimSpace(userHome) == "" {
		return false
	}
	switch engine {
	case EngineCursor:
		return fileHasMCPServer(filepath.Join(userHome, ".cursor", "mcp.json"), agentFlowMCPServerName)
	case EngineAntigravity:
		candidates := []string{
			filepath.Join(userHome, ".gemini", "antigravity", "mcp_config.json"),
			filepath.Join(userHome, ".gemini", "config", "mcp_config.json"),
			filepath.Join(userHome, ".gemini", "mcp.json"),
		}
		for _, p := range candidates {
			if fileHasMCPServer(p, agentFlowMCPServerName) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

func fileHasMCPServer(path, serverName string) bool {
	raw, err := os.ReadFile(path)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return false
	}
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return false
	}
	if servers, ok := root["mcpServers"].(map[string]any); ok {
		if _, exists := servers[serverName]; exists {
			return true
		}
	}
	return false
}

// SyncManagedMCP configures the built-in AgentFlow MCP server for engines that read local MCP config files.
func SyncManagedMCP(ctx context.Context, engine EngineID, binPath, userHome string, mcpCfg MCPConfig) error {
	if !mcpCfg.Configured || mcpCfg.Endpoint == "" {
		return errors.New(i18n.Pick("未配置 AgentFlow 服务端地址，无法写入 MCP 配置", "AgentFlow server URL is not configured; cannot write MCP config"))
	}

	switch engine {
	case EngineAntigravity:
		if strings.TrimSpace(binPath) == "" {
			binPath = FindEngineBinary(EngineAntigravity, userHome)
		}
		if binPath == "" {
			return errors.New(i18n.Pick("未检测到 agy 命令", "agy command not found"))
		}
		args := []string{"mcp", "add", "--type", "http"}
		if mcpCfg.APIKey != "" {
			args = append(args, "--header", "Authorization: Bearer "+mcpCfg.APIKey)
		}
		args = append(args, agentFlowMCPServerName, mcpCfg.Endpoint)

		runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		cmd := exec.CommandContext(runCtx, binPath, args...)
		cmd.Env = append(os.Environ(), "AGENT_FLOW_INTERNAL=1", "PATH="+EnrichedPATH(binPath, userHome))
		configureNoWindowCmd(cmd)
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if msg == "" {
				msg = err.Error()
			}
			return fmt.Errorf(i18n.Pick("agy mcp add 失败: %s", "agy mcp add failed: %s"), msg)
		}
		return nil

	case EngineCursor:
		if strings.TrimSpace(userHome) == "" {
			return errors.New(i18n.Pick("无法定位用户目录，不能写入 ~/.cursor/mcp.json", "unable to resolve home directory; cannot write ~/.cursor/mcp.json"))
		}
		mcpPath := filepath.Join(userHome, ".cursor", "mcp.json")
		if err := mergeCursorMCPConfig(mcpPath, mcpCfg); err != nil {
			return err
		}
		if strings.TrimSpace(binPath) == "" {
			binPath = FindEngineBinary(EngineCursor, userHome)
		}
		if binPath != "" {
			runCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(runCtx, binPath, "mcp", "enable", agentFlowMCPServerName)
			cmd.Env = append(os.Environ(), "AGENT_FLOW_INTERNAL=1", "PATH="+EnrichedPATH(binPath, userHome))
			configureNoWindowCmd(cmd)
			_, _ = cmd.CombinedOutput()
		}
		return nil

	default:
		// Ephemeral MCP engines (claude-code, codex, workbuddy) receive MCP inline per run.
		return nil
	}
}

func mergeCursorMCPConfig(path string, mcpCfg MCPConfig) error {
	root := make(map[string]any)
	raw, err := os.ReadFile(path)
	if err == nil && len(bytes.TrimSpace(raw)) > 0 {
		if jErr := json.Unmarshal(raw, &root); jErr != nil {
			return fmt.Errorf(i18n.Pick("解析 %s 失败: %w", "failed to parse %s: %w"), path, jErr)
		}
		_ = os.WriteFile(path+".bak", raw, 0o600)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	servers, ok := root["mcpServers"].(map[string]any)
	if !ok || servers == nil {
		servers = make(map[string]any)
	}
	entry := map[string]any{
		"url": mcpCfg.Endpoint,
	}
	if mcpCfg.APIKey != "" {
		entry["headers"] = map[string]string{
			"Authorization": "Bearer " + mcpCfg.APIKey,
		}
	}
	servers[agentFlowMCPServerName] = entry
	root["mcpServers"] = servers

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, out, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// TestMCPConnection sends JSON-RPC initialize + tools/list to verify live AgentFlow MCP connectivity.
func TestMCPConnection(ctx context.Context, mcpCfg MCPConfig) MCPCheckResult {
	res := MCPCheckResult{
		Configured: mcpCfg.Configured,
		Endpoint:   mcpCfg.Endpoint,
	}
	if !mcpCfg.Configured || mcpCfg.Endpoint == "" {
		res.Error = i18n.Pick("尚未配置服务端地址", "Server URL is not configured")
		return res
	}

	client := &http.Client{Timeout: 8 * time.Second}
	initReq := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": "2025-03-26",
			"capabilities":    map[string]any{},
			"clientInfo": map[string]any{
				"name":    "agent-flow-desktop",
				"version": "1.0.0",
			},
		},
	}
	sessionID, err := callMCPJSONRPC(ctx, client, mcpCfg, "", initReq, nil)
	if err != nil {
		res.Error = err.Error()
		return res
	}

	listReq := map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
		"params":  map[string]any{},
	}
	var listResp struct {
		Result *struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if _, err := callMCPJSONRPC(ctx, client, mcpCfg, sessionID, listReq, &listResp); err != nil {
		res.Error = err.Error()
		return res
	}
	if listResp.Error != nil {
		res.Error = listResp.Error.Message
		return res
	}
	if listResp.Result != nil {
		res.Tools = make([]string, 0, len(listResp.Result.Tools))
		for _, t := range listResp.Result.Tools {
			if t.Name != "" {
				res.Tools = append(res.Tools, t.Name)
			}
		}
		res.ToolCount = len(res.Tools)
	}
	res.Connected = true
	return res
}

func callMCPJSONRPC(ctx context.Context, client *http.Client, mcpCfg MCPConfig, sessionID string, payload any, out any) (string, error) {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, mcpCfg.Endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if mcpCfg.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+mcpCfg.APIKey)
	}
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(raw))
		if len(msg) > 240 {
			msg = msg[:240]
		}
		return "", fmt.Errorf("MCP HTTP %d: %s", resp.StatusCode, msg)
	}

	nextSessionID := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id"))
	if nextSessionID == "" {
		nextSessionID = sessionID
	}

	if out != nil {
		jsonData := extractJSONFromMCPResponse(resp.Header.Get("Content-Type"), raw)
		if len(bytes.TrimSpace(jsonData)) > 0 {
			if err := json.Unmarshal(jsonData, out); err != nil {
				return nextSessionID, err
			}
		}
	}
	return nextSessionID, nil
}

func extractJSONFromMCPResponse(contentType string, raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") || bytes.HasPrefix(trimmed, []byte("event:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		scanner := bufio.NewScanner(bytes.NewReader(trimmed))
		scanner.Buffer(make([]byte, 16*1024), 2*1024*1024)
		var lastData []byte
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if strings.HasPrefix(line, "data:") {
				d := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
				if d != "" && d != "[DONE]" {
					lastData = []byte(d)
				}
			}
		}
		if len(lastData) > 0 {
			return lastData
		}
	}
	return trimmed
}
