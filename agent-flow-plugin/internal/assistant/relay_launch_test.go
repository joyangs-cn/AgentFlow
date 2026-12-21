package assistant

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"modelreporter/agent-flow/internal/installer"
)

func TestBuildPOSIXRelayScriptEscapingAndModes(t *testing.T) {
	script := BuildPOSIXRelayScript(
		EngineClaude,
		"/opt/bin/claude",
		"/opt/bin:/usr/bin",
		"/tmp/my project's dir",
		"/tmp/relay-prompts/share'1.prompt.txt",
		"Fix bug $HOME 'quote'",
	)
	for _, want := range []string{
		"#!/usr/bin/env bash",
		"unset AGENT_FLOW_INTERNAL",
		`cd '/tmp/my project'"'"'s dir' || exit 1`,
		`PROMPT_TEXT="$(cat '/tmp/relay-prompts/share'"'"'1.prompt.txt')"`,
		`'/opt/bin/claude' "$PROMPT_TEXT"`,
	} {
		if !strings.Contains(script, want) {
			t.Fatalf("expected %q in POSIX relay script:\n%s", want, script)
		}
	}

	agScript := BuildPOSIXRelayScript(
		EngineAntigravity,
		"/usr/local/bin/agy",
		"/usr/local/bin:/usr/bin",
		"/tmp/ag-proj",
		"/tmp/p.txt",
		"AG Handoff",
	)
	if !strings.Contains(agScript, "'/usr/local/bin/agy' '/tmp/ag-proj'") {
		t.Fatalf("expected agy launched with projectDir:\n%s", agScript)
	}
	if strings.Contains(agScript, "PROMPT_TEXT=") {
		t.Fatalf("agy script should not inject prompt as positional arg:\n%s", agScript)
	}
}

func TestBuildWindowsRelayScriptEscaping(t *testing.T) {
	script := BuildWindowsRelayScript(
		EngineCodex,
		`C:\Tools\codex.exe`,
		`C:\Tools;C:\Windows\System32`,
		`C:\Work\demo`,
		`C:\Temp\prompt.txt`,
		`Check A & B | 100% <ok>`,
	)
	if !strings.Contains(script, "\r\n") {
		t.Fatalf("expected CRLF in Windows relay script")
	}
	if !strings.Contains(script, `cd /d "C:\Work\demo"`) {
		t.Fatalf("missing cd /d in Windows script:\n%s", script)
	}
	if !strings.Contains(script, `A ^& B ^| 100%% ^<ok^>`) {
		t.Fatalf("expected special chars escaped in echo title:\n%s", script)
	}
}

func TestDetectAndLaunchRelayTarget(t *testing.T) {
	fakeBinDir := t.TempDir()
	fakeHome := t.TempDir()
	fakeProj := t.TempDir()
	t.Setenv("PATH", fakeBinDir)

	claudeBinName := "claude"
	if runtime.GOOS == "windows" {
		claudeBinName = "claude.exe"
	}
	claudeBin := filepath.Join(fakeBinDir, claudeBinName)
	if err := os.WriteFile(claudeBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	mcpItems := []installer.MCPStatusItem{
		{Target: installer.TargetClaude, Status: installer.MCPStatusConfigured},
		{Target: installer.TargetCodex, Status: installer.MCPStatusNotInstalled},
	}
	targets := DetectRelayLaunchTargets(fakeHome, mcpItems, nil)
	if len(targets) != len(AllEngines) {
		t.Fatalf("expected %d targets, got %d", len(AllEngines), len(targets))
	}
	var claudeTarget *RelayLaunchTarget
	for i := range targets {
		if targets[i].ID == EngineClaude {
			claudeTarget = &targets[i]
		}
	}
	if claudeTarget == nil || !claudeTarget.CLIAvailable || !claudeTarget.MCPConfigured || !claudeTarget.SupportsPromptArg {
		t.Fatalf("unexpected claude target detection: %+v", claudeTarget)
	}

	// Unsupported agent fails.
	if _, err := LaunchRelayTarget(context.Background(), RelayLaunchRequest{
		Agent: "unknown-tool",
	}); err == nil {
		t.Fatalf("expected error for unsupported target agent")
	}

	// Missing project directory fails when CreateDir=false.
	if _, err := LaunchRelayTarget(context.Background(), RelayLaunchRequest{
		Agent:      EngineClaude,
		ProjectDir: filepath.Join(fakeProj, "does-not-exist"),
		UserHome:   fakeHome,
		HomeDir:    t.TempDir(),
	}); err == nil {
		t.Fatalf("expected error for non-existent project directory")
	}

	// Empty project directory fails (must enter target folder first).
	if _, err := LaunchRelayTarget(context.Background(), RelayLaunchRequest{
		Agent:    EngineClaude,
		UserHome: fakeHome,
		HomeDir:  t.TempDir(),
	}); err == nil {
		t.Fatalf("expected error when project directory is empty")
	}

	// Mock terminal launcher and verify prompt file creation (0600) + CreateDir + WriteHandoffFile.
	origTerm := relayOpenTerminalFn
	defer func() { relayOpenTerminalFn = origTerm }()
	var gotScript string
	relayOpenTerminalFn = func(_ context.Context, scriptPath string, _ EngineID, _ string) (string, error) {
		gotScript = scriptPath
		return "MockTerminal", nil
	}

	newProjDir := filepath.Join(fakeProj, "new-relay-project")
	homeDir := t.TempDir()
	res, err := LaunchRelayTarget(context.Background(), RelayLaunchRequest{
		Agent:            EngineClaude,
		Mode:             "cli",
		ProjectDir:       newProjDir,
		CreateDir:        true,
		WriteHandoffFile: true,
		Prompt:           "Please call get_shared_session(share_id='shr_123')",
		ShareID:          "shr_123",
		Title:            "Checkout Relay",
		UserHome:         fakeHome,
		HomeDir:          homeDir,
	})
	if err != nil {
		t.Fatalf("LaunchRelayTarget failed: %v", err)
	}
	if !res.DirCreated || res.HandoffFile == "" {
		t.Fatalf("expected DirCreated=true and HandoffFile set, got %+v", res)
	}
	if _, sErr := os.Stat(res.HandoffFile); sErr != nil {
		t.Fatalf("expected handoff file created at %s: %v", res.HandoffFile, sErr)
	}
	if res.Agent != EngineClaude || res.Mode != "cli" || res.Launcher != "MockTerminal" || res.PromptFile == "" || gotScript == "" {
		t.Fatalf("unexpected launch result: %+v (script=%s)", res, gotScript)
	}
	if runtime.GOOS != "windows" {
		if !res.PromptInjected {
			t.Fatalf("expected PromptInjected=true for claude on POSIX")
		}
		info, sErr := os.Stat(res.PromptFile)
		if sErr != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 prompt file %s (err=%v info=%v)", res.PromptFile, sErr, info)
		}
	}
	rawPrompt, err := os.ReadFile(res.PromptFile)
	if err != nil || !strings.Contains(string(rawPrompt), "shr_123") {
		t.Fatalf("unexpected prompt file content: err=%v body=%s", err, string(rawPrompt))
	}

	// Verify DetectedAppPath is honored in IDE mode and forward-slash ~/ path expands on all OSes.
	customIDE := filepath.Join(fakeProj, "CustomCursor.app")
	if err := os.MkdirAll(customIDE, 0o755); err != nil {
		t.Fatal(err)
	}
	origIDE := relayOpenIDEFn
	defer func() { relayOpenIDEFn = origIDE }()
	var gotIDEPath, gotIDEDir string
	relayOpenIDEFn = func(_ context.Context, _ EngineID, idePath, projectDir string) (string, error) {
		gotIDEPath = idePath
		gotIDEDir = projectDir
		return "CustomCursor", nil
	}
	ideRes, err := LaunchRelayTarget(context.Background(), RelayLaunchRequest{
		Agent:           EngineCursor,
		Mode:            "ide",
		ProjectDir:      "~/tilde-relay-proj",
		CreateDir:       true,
		DetectedAppPath: customIDE,
		UserHome:        fakeHome,
		HomeDir:         homeDir,
	})
	if err != nil {
		t.Fatalf("LaunchRelayTarget IDE mode failed: %v", err)
	}
	wantDir := filepath.Join(fakeHome, "tilde-relay-proj")
	if gotIDEPath != customIDE || gotIDEDir != wantDir || ideRes.ProjectDir != wantDir || !ideRes.DirCreated {
		t.Fatalf("unexpected IDE launch: idePath=%q (want %q), dir=%q (want %q), res=%+v", gotIDEPath, customIDE, gotIDEDir, wantDir, ideRes)
	}
}
