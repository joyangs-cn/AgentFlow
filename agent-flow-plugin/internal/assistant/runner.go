package assistant

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"modelreporter/agent-flow/internal/i18n"
)

const (
	maxScannerLineBytes = 4 * 1024 * 1024
	maxStderrBytes      = 8 * 1024
)

// RunRequest configures a single local CLI invocation.
type RunRequest struct {
	Engine            EngineID
	BinaryPath        string
	Prompt            string
	ExternalSessionID string
	Permission        PermissionMode
	IsScheduled       bool
	WorkspaceDir      string
	UserHome          string
	HomeDir           string
	MCP               MCPConfig
	AutoSyncMCP       bool
	OnEvent           func(StreamEvent)
}

// RunResult summarizes the outcome of a completed CLI invocation.
type RunResult struct {
	Content           string
	ExternalSessionID string
	ToolCalls         []ToolEvent
	DurationMs        int64
	Stderr            string
}

// PreparedCommand describes the resolved CLI command, arguments, env, and optional stdin.
type PreparedCommand struct {
	BinaryPath string
	Args       []string
	Env        []string
	Dir        string
	Stdin      string
	Cleanup    func()
}

// ExecFunc allows unit tests to intercept actual OS command creation.
type ExecFunc func(ctx context.Context, binary string, args ...string) *exec.Cmd

// Runner executes prompts via local AI CLI tools with streaming stdout parsing.
type Runner struct {
	ExecFactory ExecFunc

	mcpMu        sync.Mutex
	syncedEngine map[EngineID]string
}

// NewRunner constructs a Runner.
func NewRunner() *Runner {
	return &Runner{
		syncedEngine: make(map[EngineID]string),
	}
}

// AssistantWorkspaceDir returns the isolated workspace directory ~/.model-reporter/assistant-workspace.
func AssistantWorkspaceDir(homeDir string) string {
	base := strings.TrimSpace(homeDir)
	if base == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(base), "assistant-workspace")
}

// PrepareCommand builds the command line, environment, and temp MCP config for an engine.
func (r *Runner) PrepareCommand(ctx context.Context, req RunRequest) (PreparedCommand, error) {
	engine := NormalizeEngineID(string(req.Engine))
	if !IsValidEngine(engine) {
		return PreparedCommand{}, fmt.Errorf(i18n.Pick("不支持的本地工具: %s", "unsupported local engine: %s"), req.Engine)
	}
	binPath := strings.TrimSpace(req.BinaryPath)
	if binPath == "" {
		binPath = FindEngineBinary(engine, req.UserHome)
	}
	if binPath == "" {
		return PreparedCommand{}, fmt.Errorf(i18n.Pick("未检测到本地 %s CLI 命令", "local %s CLI command not found"), EngineDisplayName(engine))
	}

	perm := req.Permission
	if req.IsScheduled || perm == "" {
		perm = ModeReadOnly
	}

	workDir := strings.TrimSpace(req.WorkspaceDir)
	if workDir == "" {
		workDir = AssistantWorkspaceDir(req.HomeDir)
	}
	if workDir != "" {
		_ = os.MkdirAll(workDir, 0o700)
	}

	var cleanups []func()
	cleanupAll := func() {
		for i := len(cleanups) - 1; i >= 0; i-- {
			if cleanups[i] != nil {
				cleanups[i]()
			}
		}
	}

	envMap := environMap(os.Environ())
	envMap["PATH"] = EnrichedPATH(binPath, req.UserHome)
	envMap["AGENT_FLOW_INTERNAL"] = "1"
	envMap["NO_COLOR"] = "1"

	var args []string
	var stdinPayload string

	switch engine {
	case EngineClaude:
		args = []string{"-p", "--output-format", "stream-json", "--verbose"}
		if req.MCP.Configured {
			tmpPath, cleanup, err := WriteTempMCPConfigFile(req.MCP)
			if err != nil {
				cleanupAll()
				return PreparedCommand{}, err
			}
			cleanups = append(cleanups, cleanup)
			args = append(args, "--mcp-config", tmpPath)
			if req.IsScheduled {
				args = append(args, "--strict-mcp-config")
			}
		}
		if sid := strings.TrimSpace(req.ExternalSessionID); sid != "" {
			args = append(args, "--resume", sid)
		}
		args = append(args, "--permission-mode", "bypassPermissions")
		if perm == ModeReadOnly {
			disallowed := "Edit,Write,NotebookEdit,Bash"
			if req.IsScheduled {
				disallowed += ",WebFetch,WebSearch"
			}
			args = append(args, "--disallowedTools", disallowed)
		}
		args = append(args, "--", req.Prompt)

	case EngineCodex:
		var mcpArgs []string
		if req.MCP.Configured && req.MCP.Endpoint != "" {
			mcpArgs = append(mcpArgs, "-c", fmt.Sprintf(`mcp_servers.%s.url=%q`, agentFlowMCPServerName, req.MCP.Endpoint))
			if req.MCP.APIKey != "" {
				mcpArgs = append(mcpArgs, "-c", fmt.Sprintf(`mcp_servers.%s.bearer_token_env_var=%q`, agentFlowMCPServerName, "AGENTFLOW_MCP_TOKEN"))
				envMap["AGENTFLOW_MCP_TOKEN"] = req.MCP.APIKey
			}
		}
		if sid := strings.TrimSpace(req.ExternalSessionID); sid != "" {
			args = append(args, "exec", "resume", sid, "--json", "--skip-git-repo-check")
			args = append(args, mcpArgs...)
			args = append(args, "-")
		} else {
			sandboxMode := "read-only"
			if perm == ModeFull {
				sandboxMode = "workspace-write"
			}
			args = append(args, "exec", "--json", "--skip-git-repo-check", "-s", sandboxMode)
			if workDir != "" {
				args = append(args, "-C", workDir)
			}
			if req.IsScheduled {
				args = append(args, "--ephemeral")
			}
			args = append(args, mcpArgs...)
			args = append(args, "-")
		}
		stdinPayload = req.Prompt

	case EngineAntigravity:
		if req.MCP.Configured && req.AutoSyncMCP {
			r.ensureManagedMCPSynced(ctx, EngineAntigravity, binPath, req.UserHome, req.MCP)
		}
		args = []string{"--output-format", "stream-json", "--dangerously-skip-permissions"}
		if sid := strings.TrimSpace(req.ExternalSessionID); sid != "" {
			args = append(args, "--resume", sid)
		}
		if perm == ModeReadOnly {
			args = append(args, "--mode", "plan")
		} else {
			args = append(args, "--mode", "auto")
		}
		args = append(args, "-p="+req.Prompt)

	case EngineCursor:
		if req.MCP.Configured && req.AutoSyncMCP {
			r.ensureManagedMCPSynced(ctx, EngineCursor, binPath, req.UserHome, req.MCP)
		}
		args = []string{"-p", "--output-format", "stream-json", "--stream-partial-output", "--force"}
		if sid := strings.TrimSpace(req.ExternalSessionID); sid != "" {
			args = append(args, "--resume", sid)
		}
		if perm == ModeReadOnly {
			args = append(args, "--mode", "ask")
		}
		args = append(args, req.Prompt)

	case EngineWorkBuddy:
		args = []string{"-p", "--output-format", "stream-json", "-y"}
		if req.MCP.Configured {
			tmpPath, cleanup, err := WriteTempMCPConfigFile(req.MCP)
			if err != nil {
				cleanupAll()
				return PreparedCommand{}, err
			}
			cleanups = append(cleanups, cleanup)
			args = append(args, "--mcp-config", tmpPath)
			if req.IsScheduled || perm == ModeReadOnly {
				args = append(args, "--strict-mcp-config")
			}
		}
		args = append(args, req.Prompt)
	}

	return PreparedCommand{
		BinaryPath: binPath,
		Args:       args,
		Env:        flattenEnvMap(envMap),
		Dir:        workDir,
		Stdin:      stdinPayload,
		Cleanup:    cleanupAll,
	}, nil
}

func (r *Runner) ensureManagedMCPSynced(ctx context.Context, engine EngineID, binPath, userHome string, mcpCfg MCPConfig) {
	sig := mcpCfg.Endpoint + "|" + mcpCfg.APIKey
	r.mcpMu.Lock()
	if r.syncedEngine == nil {
		r.syncedEngine = make(map[EngineID]string)
	}
	already := r.syncedEngine[engine] == sig
	r.mcpMu.Unlock()
	if already {
		return
	}
	if err := SyncManagedMCP(ctx, engine, binPath, userHome, mcpCfg); err == nil {
		r.mcpMu.Lock()
		r.syncedEngine[engine] = sig
		r.mcpMu.Unlock()
	}
}

// Run executes the prepared local CLI command and streams parsed events via req.OnEvent.
func (r *Runner) Run(ctx context.Context, req RunRequest) (RunResult, error) {
	if ctxErr := ctx.Err(); ctxErr != nil {
		if errors.Is(ctxErr, context.Canceled) {
			return RunResult{}, context.Canceled
		}
		return RunResult{}, fmt.Errorf(i18n.Pick("执行已取消或超时: %w", "execution canceled or timed out: %w"), ctxErr)
	}

	started := time.Now()
	prep, err := r.PrepareCommand(ctx, req)
	if err != nil {
		return RunResult{}, err
	}
	if prep.Cleanup != nil {
		defer prep.Cleanup()
	}

	factory := r.ExecFactory
	if factory == nil {
		factory = exec.CommandContext
	}
	cmd := factory(ctx, prep.BinaryPath, prep.Args...)
	if len(cmd.Env) > 0 {
		cmd.Env = append(prep.Env, cmd.Env...)
	} else {
		cmd.Env = prep.Env
	}
	if prep.Dir != "" {
		cmd.Dir = prep.Dir
	}
	if prep.Stdin != "" {
		cmd.Stdin = strings.NewReader(prep.Stdin)
	}
	configureNoWindowCmd(cmd)

	var parser StreamParser
	var toolCalls []ToolEvent
	var extSessionID string
	var streamErr string

	lineWriter := &lineCallbackWriter{
		maxLine: maxScannerLineBytes,
		onLine: func(line string) {
			if ctx.Err() != nil {
				return
			}
			events := parser.ParseLine(line)
			for _, ev := range events {
				if ev.SessionID != "" {
					extSessionID = ev.SessionID
				}
				if ev.ToolEvent != nil {
					toolCalls = mergeToolEvent(toolCalls, *ev.ToolEvent)
				}
				if ev.Error != "" {
					streamErr = ev.Error
				}
				if req.OnEvent != nil {
					req.OnEvent(ev)
				}
			}
		},
	}

	var stderrBuf boundedBuffer
	cmd.Stdout = lineWriter
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		return RunResult{}, fmt.Errorf(i18n.Pick("启动 %s 失败: %w", "failed to start %s: %w"), EngineDisplayName(req.Engine), err)
	}

	waitErr := cmd.Wait()
	lineWriter.CloseAndFlush(ctx.Err() == nil)

	durMs := time.Since(started).Milliseconds()
	res := RunResult{
		Content:           strings.TrimSpace(parser.Text()),
		ExternalSessionID: extSessionID,
		ToolCalls:         toolCalls,
		DurationMs:        durMs,
		Stderr:            strings.TrimSpace(stderrBuf.String()),
	}

	if ctxErr := ctx.Err(); ctxErr != nil {
		if errors.Is(ctxErr, context.Canceled) {
			return res, context.Canceled
		}
		return res, fmt.Errorf(i18n.Pick("执行超时: %w", "execution timed out: %w"), ctxErr)
	}
	if streamErr != "" && res.Content == "" {
		return res, errors.New(streamErr)
	}
	if waitErr != nil {
		if streamErr != "" {
			return res, errors.New(streamErr)
		}
		if res.Stderr != "" {
			return res, fmt.Errorf(i18n.Pick("%s 退出异常 (%v): %s", "%s exited abnormally (%v): %s"), EngineDisplayName(req.Engine), waitErr, res.Stderr)
		}
		return res, fmt.Errorf(i18n.Pick("%s 退出异常: %w", "%s exited abnormally: %w"), EngineDisplayName(req.Engine), waitErr)
	}
	return res, nil
}

type lineCallbackWriter struct {
	mu      sync.Mutex
	buf     bytes.Buffer
	maxLine int
	closed  bool
	onLine  func(string)
}

func (w *lineCallbackWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return len(p), nil
	}
	w.buf.Write(p)
	for {
		data := w.buf.Bytes()
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			if w.maxLine > 0 && w.buf.Len() > w.maxLine {
				line := strings.TrimSuffix(w.buf.String(), "\r")
				w.buf.Reset()
				if w.onLine != nil {
					w.onLine(line)
				}
			}
			break
		}
		line := strings.TrimSuffix(string(data[:idx]), "\r")
		w.buf.Next(idx + 1)
		if w.onLine != nil {
			w.onLine(line)
		}
	}
	return len(p), nil
}

func (w *lineCallbackWriter) CloseAndFlush(flush bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	if flush && w.buf.Len() > 0 && w.onLine != nil {
		line := strings.TrimSuffix(w.buf.String(), "\r")
		w.buf.Reset()
		if line != "" {
			w.onLine(line)
		}
	}
	w.closed = true
}

func mergeToolEvent(list []ToolEvent, incoming ToolEvent) []ToolEvent {
	if incoming.Name == "" && incoming.Status != "" {
		// Update the most recent running tool when tool_result lacks explicit tool_name.
		for i := len(list) - 1; i >= 0; i-- {
			if list[i].Status == "running" {
				list[i].Status = incoming.Status
				return list
			}
		}
		return list
	}
	for i := len(list) - 1; i >= 0; i-- {
		if list[i].Name == incoming.Name && list[i].Server == incoming.Server && list[i].Status == "running" && incoming.Status != "running" {
			list[i].Status = incoming.Status
			if incoming.Summary != "" {
				list[i].Summary = incoming.Summary
			}
			return list
		}
	}
	return append(list, incoming)
}

type boundedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.buf.Len()+len(p) > maxStderrBytes {
		keep := maxStderrBytes - len(p)
		if keep <= 0 {
			b.buf.Reset()
			p = p[len(p)-maxStderrBytes:]
		} else {
			cur := b.buf.Bytes()
			if len(cur) > keep {
				trimmed := append([]byte(nil), cur[len(cur)-keep:]...)
				b.buf.Reset()
				b.buf.Write(trimmed)
			}
		}
	}
	return b.buf.Write(p)
}

func (b *boundedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func environMap(env []string) map[string]string {
	m := make(map[string]string, len(env))
	for _, entry := range env {
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			continue
		}
		m[entry[:idx]] = entry[idx+1:]
	}
	return m
}

func flattenEnvMap(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}
