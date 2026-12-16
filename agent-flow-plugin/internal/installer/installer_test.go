package installer

import (
	"bytes"
	"debug/pe"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"modelreporter/agent-flow/internal/i18n"
)

func createDummyBinary(t *testing.T, dir, name string) string {
	t.Helper()
	binPath := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatalf("mkdir for binary: %v", err)
	}
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatalf("write dummy binary: %v", err)
	}
	return binPath
}

func readJSONFile(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal %s: %v", path, err)
	}
	return out
}

func TestAllTargets(t *testing.T) {
	got := AllTargets()
	want := []Target{
		TargetClaude,
		TargetCodex,
		TargetAntigravity,
		TargetWorkBuddy,
		TargetCursor,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("AllTargets() = %v, want %v", got, want)
	}
}

func TestParseTargets(t *testing.T) {
	all := AllTargets()

	tests := []struct {
		name    string
		raw     string
		want    []Target
		wantErr bool
	}{
		{name: "empty defaults to all", raw: "", want: all},
		{name: "all lowercase", raw: "all", want: all},
		{name: "all mixed case with spaces", raw: "  ALL ", want: all},
		{name: "single target", raw: "claude-code", want: []Target{TargetClaude}},
		{name: "multiple deduplicated", raw: "codex, cursor , codex, antigravity", want: []Target{TargetCodex, TargetCursor, TargetAntigravity}},
		{name: "unknown target", raw: "claude-code,unknown-agent", wantErr: true},
		{name: "commas only", raw: " , , ", wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParseTargets(tc.raw)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ParseTargets(%q) expected error, got %v", tc.raw, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("ParseTargets(%q) unexpected error: %v", tc.raw, err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("ParseTargets(%q) = %v, want %v", tc.raw, got, tc.want)
			}
		})
	}
}

func TestInstallFreshAllTargets(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	results, err := Install(Options{
		BinaryPath: bin,
		HomeDir:    home,
	})
	if err != nil {
		t.Fatalf("Install() error: %v", err)
	}
	if len(results) != 5 {
		t.Fatalf("len(results) = %d, want 5", len(results))
	}
	for _, res := range results {
		if res.Status != "installed" {
			t.Errorf("target %s status = %q, want %q", res.Target, res.Status, "installed")
		}
		if res.BackupPath != "" {
			t.Errorf("target %s unexpected backup on fresh install: %q", res.Target, res.BackupPath)
		}
	}

	// 1. Claude Code matcher format
	claudeCfg := readJSONFile(t, filepath.Join(home, ".claude", "settings.json"))
	claudeHooks := claudeCfg["hooks"].(map[string]any)
	for _, ev := range []string{"UserPromptSubmit", "Stop"} {
		arr := claudeHooks[ev].([]any)
		if len(arr) != 1 {
			t.Fatalf("claude %s len = %d, want 1", ev, len(arr))
		}
		entry := arr[0].(map[string]any)
		if entry["matcher"] != "" {
			t.Errorf("claude %s matcher = %v, want empty string", ev, entry["matcher"])
		}
		inner := entry["hooks"].([]any)[0].(map[string]any)
		wantCmd := bin + " hook --agent claude-code --event " + ev
		if inner["type"] != "command" || inner["command"] != wantCmd {
			t.Errorf("claude %s hook = %v, want cmd %q", ev, inner, wantCmd)
		}
	}

	// 2. Codex matcher format (matcher key omitted for UserPromptSubmit / Stop)
	codexCfg := readJSONFile(t, filepath.Join(home, ".codex", "hooks.json"))
	codexHooks := codexCfg["hooks"].(map[string]any)
	for _, ev := range []string{"UserPromptSubmit", "Stop"} {
		arr := codexHooks[ev].([]any)
		group := arr[0].(map[string]any)
		if _, hasMatcher := group["matcher"]; hasMatcher {
			t.Errorf("codex %s should omit empty matcher field, got %v", ev, group["matcher"])
		}
		inner := group["hooks"].([]any)[0].(map[string]any)
		wantCmd := bin + " hook --agent codex --event " + ev
		if inner["command"] != wantCmd {
			t.Errorf("codex %s cmd = %v, want %q", ev, inner["command"], wantCmd)
		}
	}

	// 3. Antigravity flat arrays under top-level "model-reporter"
	agCfg := readJSONFile(t, filepath.Join(home, ".gemini", "config", "hooks.json"))
	agSection := agCfg["model-reporter"].(map[string]any)
	for _, ev := range []string{"PreInvocation", "Stop"} {
		arr := agSection[ev].([]any)
		if len(arr) != 1 {
			t.Fatalf("antigravity %s len = %d, want 1", ev, len(arr))
		}
		item := arr[0].(map[string]any)
		if _, hasMatcher := item["matcher"]; hasMatcher {
			t.Errorf("antigravity %s unexpectedly has matcher wrapper", ev)
		}
		wantCmd := bin + " hook --agent antigravity --event " + ev
		if item["type"] != "command" || item["command"] != wantCmd {
			t.Errorf("antigravity %s item = %v, want cmd %q", ev, item, wantCmd)
		}
	}

	// 4. WorkBuddy matcher format with 3 events
	wbCfg := readJSONFile(t, filepath.Join(home, ".workbuddy", "settings.json"))
	wbHooks := wbCfg["hooks"].(map[string]any)
	for _, ev := range []string{"UserPromptSubmit", "Stop", "SessionEnd"} {
		arr := wbHooks[ev].([]any)
		inner := arr[0].(map[string]any)["hooks"].([]any)[0].(map[string]any)
		wantCmd := bin + " hook --agent workbuddy --event " + ev
		if inner["command"] != wantCmd {
			t.Errorf("workbuddy %s cmd = %v, want %q", ev, inner["command"], wantCmd)
		}
	}

	// 5. Cursor version: 1 + flat hooks
	cursorCfg := readJSONFile(t, filepath.Join(home, ".cursor", "hooks.json"))
	if cursorCfg["version"] != float64(1) {
		t.Errorf("cursor version = %v, want 1", cursorCfg["version"])
	}
	cursorHooks := cursorCfg["hooks"].(map[string]any)
	for _, ev := range []string{"beforeSubmitPrompt", "afterAgentResponse", "stop"} {
		arr := cursorHooks[ev].([]any)
		item := arr[0].(map[string]any)
		wantCmd := bin + " hook --agent cursor --event " + ev
		if item["command"] != wantCmd {
			t.Errorf("cursor %s cmd = %v, want %q", ev, item["command"], wantCmd)
		}
	}
}

func TestInstallPreservesExistingAndCreatesBackup(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	seedFiles := map[string]string{
		filepath.Join(home, ".claude", "settings.json"): "\xEF\xBB\xBF" + `{
  "model": "claude-sonnet-4-5",
  "cleanupPeriodDays": 30,
  "hooks": {
    "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "echo pre"}]}],
    "UserPromptSubmit": [{"matcher": "", "hooks": [{"type": "command", "command": "echo user-hook"}]}]
  }
}`,
		filepath.Join(home, ".codex", "hooks.json"): `{
  "customFlag": true,
  "hooks": {
    "Stop": [{"matcher": "", "hooks": [{"type": "command", "command": "echo existing-codex"}]}]
  }
}`,
		filepath.Join(home, ".gemini", "config", "hooks.json"): `{
  "other-plugin": {
    "PreInvocation": [{"type": "command", "command": "echo other-ag"}]
  }
}`,
		filepath.Join(home, ".workbuddy", "settings.json"): `{
  "theme": "dark",
  "hooks": {
    "SessionEnd": [{"matcher": "", "hooks": [{"type": "command", "command": "echo wb-end"}]}]
  }
}`,
		filepath.Join(home, ".cursor", "hooks.json"): `{
  "version": 2,
  "workspaceMode": "strict",
  "hooks": {
    "beforeSubmitPrompt": [{"command": "echo existing-cursor"}]
  }
}`,
	}

	for p, content := range seedFiles {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	results, err := Install(Options{BinaryPath: bin, HomeDir: home})
	if err != nil {
		t.Fatalf("Install() error: %v", err)
	}
	for _, res := range results {
		if res.Status != "updated" {
			t.Errorf("target %s status = %q, want updated", res.Target, res.Status)
		}
		if res.BackupPath != res.ConfigPath+".bak" {
			t.Errorf("target %s backup = %q, want %q", res.Target, res.BackupPath, res.ConfigPath+".bak")
		}
		bakBytes, err := os.ReadFile(res.BackupPath)
		if err != nil {
			t.Fatalf("read backup %s: %v", res.BackupPath, err)
		}
		if string(bakBytes) != seedFiles[res.ConfigPath] {
			t.Errorf("backup %s does not match original content", res.BackupPath)
		}
	}

	// Verify existing fields and hooks remain intact.
	claudeCfg := readJSONFile(t, filepath.Join(home, ".claude", "settings.json"))
	if claudeCfg["model"] != "claude-sonnet-4-5" || claudeCfg["cleanupPeriodDays"] != float64(30) {
		t.Errorf("claude existing top-level fields lost: %v", claudeCfg)
	}
	claudeHooks := claudeCfg["hooks"].(map[string]any)
	if _, ok := claudeHooks["PreToolUse"]; !ok {
		t.Errorf("claude PreToolUse hook lost")
	}
	if len(claudeHooks["UserPromptSubmit"].([]any)) != 2 {
		t.Errorf("claude UserPromptSubmit len = %d, want 2", len(claudeHooks["UserPromptSubmit"].([]any)))
	}

	agCfg := readJSONFile(t, filepath.Join(home, ".gemini", "config", "hooks.json"))
	if _, ok := agCfg["other-plugin"]; !ok {
		t.Errorf("antigravity other-plugin lost")
	}
	if _, ok := agCfg["model-reporter"]; !ok {
		t.Errorf("antigravity model-reporter missing")
	}

	cursorCfg := readJSONFile(t, filepath.Join(home, ".cursor", "hooks.json"))
	if cursorCfg["version"] != float64(2) {
		t.Errorf("cursor version = %v, want preserved 2", cursorCfg["version"])
	}
	if cursorCfg["workspaceMode"] != "strict" {
		t.Errorf("cursor workspaceMode lost")
	}
	cursorPromptHooks := cursorCfg["hooks"].(map[string]any)["beforeSubmitPrompt"].([]any)
	if len(cursorPromptHooks) != 2 {
		t.Errorf("cursor beforeSubmitPrompt len = %d, want 2", len(cursorPromptHooks))
	}
}

func TestInstallIdempotentAndBinaryUpdate(t *testing.T) {
	home := t.TempDir()
	binDir := t.TempDir()
	bin1 := createDummyBinary(t, binDir, "agent-flow")
	bin2 := createDummyBinary(t, binDir, "v2/agent-flow")

	if _, err := Install(Options{BinaryPath: bin1, HomeDir: home}); err != nil {
		t.Fatalf("first install: %v", err)
	}

	// Second install with same binary should be unchanged and leave no .bak.
	results, err := Install(Options{BinaryPath: bin1, HomeDir: home})
	if err != nil {
		t.Fatalf("second install: %v", err)
	}
	for _, res := range results {
		if res.Status != "unchanged" {
			t.Errorf("target %s second install status = %q, want unchanged", res.Target, res.Status)
		}
		if res.BackupPath != "" {
			t.Errorf("target %s unexpected backup on unchanged install", res.Target)
		}
		if _, err := os.Stat(res.ConfigPath + ".bak"); !os.IsNotExist(err) {
			t.Errorf("target %s .bak should not exist after idempotent install", res.Target)
		}
	}

	// Install with new binary path should update in place without duplicating entries.
	results, err = Install(Options{BinaryPath: bin2, HomeDir: home})
	if err != nil {
		t.Fatalf("upgrade install: %v", err)
	}
	for _, res := range results {
		if res.Status != "updated" {
			t.Errorf("target %s upgrade status = %q, want updated", res.Target, res.Status)
		}
	}

	claudeCfg := readJSONFile(t, filepath.Join(home, ".claude", "settings.json"))
	arr := claudeCfg["hooks"].(map[string]any)["UserPromptSubmit"].([]any)
	if len(arr) != 1 {
		t.Fatalf("expected 1 UserPromptSubmit entry after binary update, got %d", len(arr))
	}
	cmd := arr[0].(map[string]any)["hooks"].([]any)[0].(map[string]any)["command"].(string)
	if !strings.HasPrefix(cmd, bin2+" ") {
		t.Errorf("command = %q, want prefix %q", cmd, bin2)
	}
}

func TestDoctor(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	// Before install
	items, err := Doctor(Options{HomeDir: home})
	if err != nil {
		t.Fatalf("Doctor before install: %v", err)
	}
	for _, item := range items {
		if item.Installed {
			t.Errorf("target %s unexpectedly installed before Install", item.Target)
		}
	}

	// Install all
	if _, err := Install(Options{BinaryPath: bin, HomeDir: home}); err != nil {
		t.Fatalf("Install: %v", err)
	}
	items, err = Doctor(Options{HomeDir: home})
	if err != nil {
		t.Fatalf("Doctor after install: %v", err)
	}
	for _, item := range items {
		if !item.Installed {
			t.Errorf("target %s not installed: %s", item.Target, item.Detail)
		}
	}

	// Simulate partial config in Claude (remove Stop event)
	claudePath := filepath.Join(home, ".claude", "settings.json")
	claudeCfg := readJSONFile(t, claudePath)
	delete(claudeCfg["hooks"].(map[string]any), "Stop")
	raw, _ := json.MarshalIndent(claudeCfg, "", "  ")
	if err := os.WriteFile(claudePath, raw, 0o644); err != nil {
		t.Fatal(err)
	}

	// Simulate malformed JSON in Cursor
	cursorPath := filepath.Join(home, ".cursor", "hooks.json")
	if err := os.WriteFile(cursorPath, []byte("{bad json"), 0o644); err != nil {
		t.Fatal(err)
	}

	items, err = Doctor(Options{HomeDir: home})
	if err != nil {
		t.Fatalf("Doctor partial/malformed: %v", err)
	}
	byTarget := make(map[Target]DoctorItem)
	for _, it := range items {
		byTarget[it.Target] = it
	}
	if byTarget[TargetClaude].Installed || !strings.Contains(byTarget[TargetClaude].Detail, "Stop") {
		t.Errorf("claude doctor unexpected: %+v", byTarget[TargetClaude])
	}
	if byTarget[TargetCursor].Installed || !strings.Contains(byTarget[TargetCursor].Detail, "parse") {
		t.Errorf("cursor doctor unexpected: %+v", byTarget[TargetCursor])
	}
	if !byTarget[TargetCodex].Installed {
		t.Errorf("codex should still be installed: %+v", byTarget[TargetCodex])
	}

	// Remove binary and verify Doctor warns while reporting Installed=true for healthy targets.
	if err := os.Remove(bin); err != nil {
		t.Fatal(err)
	}
	items, err = Doctor(Options{HomeDir: home, Targets: []Target{TargetCodex}})
	if err != nil {
		t.Fatal(err)
	}
	if !items[0].Installed || !items[0].BinaryMissing || (!strings.Contains(items[0].Detail, "binary not found") && !strings.Contains(items[0].Detail, "未找到可执行文件")) {
		t.Errorf("codex missing binary warning expected, got: %+v", items[0])
	}
}

func TestUninstallPreservesUserConfig(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	// Seed Claude and Cursor with user hooks + fields
	claudePath := filepath.Join(home, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(claudePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(claudePath, []byte(`{
  "env": {"FOO": "bar"},
  "hooks": {
    "UserPromptSubmit": [{"matcher": "", "hooks": [{"type": "command", "command": "echo keep-me"}]}]
  }
}`), 0o644); err != nil {
		t.Fatal(err)
	}

	cursorPath := filepath.Join(home, ".cursor", "hooks.json")
	if err := os.MkdirAll(filepath.Dir(cursorPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cursorPath, []byte(`{
  "version": 2,
  "hooks": {
    "stop": [{"command": "echo keep-cursor-stop"}]
  }
}`), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := Install(Options{BinaryPath: bin, HomeDir: home}); err != nil {
		t.Fatalf("Install: %v", err)
	}

	results, err := Uninstall(Options{HomeDir: home})
	if err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	for _, res := range results {
		if res.Status != "uninstalled" {
			t.Errorf("target %s status = %q, want uninstalled", res.Target, res.Status)
		}
		if res.BackupPath != res.ConfigPath+".bak" {
			t.Errorf("target %s missing backup path", res.Target)
		}
	}

	// Verify user fields and hooks remain intact.
	claudeCfg := readJSONFile(t, claudePath)
	if claudeCfg["env"].(map[string]any)["FOO"] != "bar" {
		t.Errorf("claude env lost")
	}
	claudeHooks := claudeCfg["hooks"].(map[string]any)
	if _, hasStop := claudeHooks["Stop"]; hasStop {
		t.Errorf("claude Stop hook should be removed")
	}
	ups := claudeHooks["UserPromptSubmit"].([]any)
	if len(ups) != 1 || ups[0].(map[string]any)["hooks"].([]any)[0].(map[string]any)["command"] != "echo keep-me" {
		t.Errorf("claude user hook corrupted: %v", ups)
	}

	cursorCfg := readJSONFile(t, cursorPath)
	if cursorCfg["version"] != float64(2) {
		t.Errorf("cursor version lost: %v", cursorCfg["version"])
	}
	cursorHooks := cursorCfg["hooks"].(map[string]any)
	if _, hasPrompt := cursorHooks["beforeSubmitPrompt"]; hasPrompt {
		t.Errorf("cursor beforeSubmitPrompt should be removed")
	}
	if len(cursorHooks["stop"].([]any)) != 1 {
		t.Errorf("cursor stop user hook corrupted: %v", cursorHooks["stop"])
	}

	// Antigravity should no longer contain model-reporter key
	agCfg := readJSONFile(t, filepath.Join(home, ".gemini", "config", "hooks.json"))
	if _, hasMR := agCfg["model-reporter"]; hasMR {
		t.Errorf("antigravity model-reporter key should be removed: %v", agCfg)
	}

	// Doctor should report uninstalled across all targets.
	items, err := Doctor(Options{HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if it.Installed {
			t.Errorf("target %s still reported installed after Uninstall", it.Target)
		}
	}

	// Second uninstall is a safe no-op.
	results2, err := Uninstall(Options{HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, res := range results2 {
		if res.Status != "not_installed" {
			t.Errorf("second uninstall target %s status = %q, want not_installed", res.Target, res.Status)
		}
	}
}

func TestDryRun(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	results, err := Install(Options{
		BinaryPath: bin,
		HomeDir:    home,
		DryRun:     true,
	})
	if err != nil {
		t.Fatalf("Install dry-run: %v", err)
	}
	for _, res := range results {
		if res.Status != "dry-run" {
			t.Errorf("target %s status = %q, want dry-run", res.Target, res.Status)
		}
		if _, err := os.Stat(res.ConfigPath); !os.IsNotExist(err) {
			t.Errorf("dry-run created file %s", res.ConfigPath)
		}
	}

	// Real install, then uninstall dry-run must leave hooks installed.
	if _, err := Install(Options{BinaryPath: bin, HomeDir: home}); err != nil {
		t.Fatal(err)
	}
	unResults, err := Uninstall(Options{HomeDir: home, DryRun: true})
	if err != nil {
		t.Fatalf("Uninstall dry-run: %v", err)
	}
	for _, res := range unResults {
		if res.Status != "dry-run" {
			t.Errorf("uninstall dry-run target %s status = %q, want dry-run", res.Target, res.Status)
		}
		if _, err := os.Stat(res.ConfigPath + ".bak"); !os.IsNotExist(err) {
			t.Errorf("uninstall dry-run created backup %s.bak", res.ConfigPath)
		}
	}

	items, err := Doctor(Options{HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if !it.Installed {
			t.Errorf("target %s was removed during dry-run uninstall", it.Target)
		}
	}
}

func TestBinaryPathWithSpaces(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, filepath.Join(t.TempDir(), "my tools"), "agent-flow")

	if _, err := Install(Options{BinaryPath: bin, HomeDir: home}); err != nil {
		t.Fatalf("Install with space binary: %v", err)
	}

	items, err := Doctor(Options{HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if !it.Installed {
			t.Errorf("target %s not detected with spaced binary: %s", it.Target, it.Detail)
		}
		if it.BinaryMissing {
			t.Errorf("target %s false missing binary warning: %s", it.Target, it.Detail)
		}
	}

	// Idempotent check
	res2, err := Install(Options{BinaryPath: bin, HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range res2 {
		if r.Status != "unchanged" {
			t.Errorf("target %s status = %q, want unchanged", r.Target, r.Status)
		}
	}

	// Uninstall check
	unRes, err := Uninstall(Options{HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range unRes {
		if r.Status != "uninstalled" {
			t.Errorf("target %s status = %q, want uninstalled", r.Target, r.Status)
		}
	}
}

func TestIsUnstableBinaryPathAndExtractDetail(t *testing.T) {
	unstableCases := []string{
		"",
		"   ",
		"/var/folders/j2/4_74698d3fz0s47bzdftysr80000gn/T/AppTranslocation/0FB7BE-4BB1-8D73-F84B7A7EA7AF/d/AgentFlow 2.app/Contents/MacOS/agent-flow",
		"/Applications/AgentFlow.app/Contents/MacOS/agent-flow",
		"/Users/liw003/Downloads/agent-flow",
		`C:\Users\dev\AppData\Local\Temp\agent-flow.exe`,
		"/nonexistent/permanent/path/agent-flow",
		t.TempDir(), // directory, not regular file
	}
	for _, tc := range unstableCases {
		if !IsUnstableBinaryPath(tc) {
			t.Errorf("IsUnstableBinaryPath(%q) = false, want true", tc)
		}
	}

	if !IsAppTranslocationOrBundlePath("/var/folders/j2/T/AppTranslocation/123/d/AgentFlow.app/Contents/MacOS/agent-flow") {
		t.Errorf("expected IsAppTranslocationOrBundlePath=true for AppTranslocation")
	}
	if !IsAppTranslocationOrBundlePath("/Users/dev/Downloads/agent-flow") {
		t.Errorf("expected IsAppTranslocationOrBundlePath=true for Downloads")
	}
	if IsAppTranslocationOrBundlePath("/Users/dev/.local/bin/agent-flow") {
		t.Errorf("expected IsAppTranslocationOrBundlePath=false for ~/.local/bin")
	}

	// Bare command name (resolved via PATH) should not be flagged as unstable.
	if IsUnstableBinaryPath("agent-flow") {
		t.Errorf("expected bare command name not to be flagged unstable")
	}

	// Existing system binary outside temp/bundle/downloads is stable.
	if _, err := os.Stat("/bin/sh"); err == nil && IsUnstableBinaryPath("/bin/sh") {
		t.Errorf("expected existing /bin/sh to be stable")
	}

	// ExtractBinaryPathsFromDetail
	d1 := "all 2 hooks configured (binary: /Users/a/.local/bin/agent-flow, /Users/a/.model-reporter/bin/agent-flow)"
	p1 := ExtractBinaryPathsFromDetail(d1)
	if !reflect.DeepEqual(p1, []string{"/Users/a/.local/bin/agent-flow", "/Users/a/.model-reporter/bin/agent-flow"}) {
		t.Fatalf("ExtractBinaryPathsFromDetail(d1) = %v", p1)
	}
	d2 := "all 2 hooks configured (warning: binary not found: /Applications/AgentFlow 2.app/Contents/MacOS/agent-flow)"
	p2 := ExtractBinaryPathsFromDetail(d2)
	if !reflect.DeepEqual(p2, []string{"/Applications/AgentFlow 2.app/Contents/MacOS/agent-flow"}) {
		t.Fatalf("ExtractBinaryPathsFromDetail(d2) = %v", p2)
	}
	d3 := "已配置全部 2 个 hooks（警告：未找到可执行文件：/Applications/AgentFlow 2.app/Contents/MacOS/agent-flow）"
	p3 := ExtractBinaryPathsFromDetail(d3)
	if !reflect.DeepEqual(p3, []string{"/Applications/AgentFlow 2.app/Contents/MacOS/agent-flow"}) {
		t.Fatalf("ExtractBinaryPathsFromDetail(d3) = %v", p3)
	}
	d4 := "已配置全部 2 个 hooks（可执行文件：/Users/a/.local/bin/agent-flow, /Users/a/.model-reporter/bin/agent-flow）"
	p4 := ExtractBinaryPathsFromDetail(d4)
	if !reflect.DeepEqual(p4, []string{"/Users/a/.local/bin/agent-flow", "/Users/a/.model-reporter/bin/agent-flow"}) {
		t.Fatalf("ExtractBinaryPathsFromDetail(d4) = %v", p4)
	}
}

func TestEnsureStableBinaryCreatesCleanExecutableAndUpdatesChangedSource(t *testing.T) {
	userHome := t.TempDir()
	mrHome := filepath.Join(userHome, ".model-reporter")
	srcDir := t.TempDir()
	srcBin := filepath.Join(srcDir, "agent-flow")
	if err := os.WriteFile(srcBin, []byte("#!/bin/sh\necho v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	target, err := EnsureStableBinary(userHome, mrHome, srcBin)
	if err != nil {
		t.Fatalf("EnsureStableBinary v1 failed: %v", err)
	}
	wantTarget := StableBinaryPath(userHome, mrHome)
	if target != wantTarget {
		t.Fatalf("target = %q, want %q", target, wantTarget)
	}

	info1, err := os.Stat(target)
	if err != nil {
		t.Fatalf("stat target failed: %v", err)
	}
	if info1.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected executable permissions on %s, got %v", target, info1.Mode().Perm())
	}
	gotBytes1, _ := os.ReadFile(target)
	if string(gotBytes1) != "#!/bin/sh\necho v1\n" {
		t.Fatalf("unexpected target bytes: %q", string(gotBytes1))
	}

	// Idempotent call with unchanged source does not rewrite file.
	mod1 := info1.ModTime()
	target2, err := EnsureStableBinary(userHome, mrHome, srcBin)
	if err != nil || target2 != target {
		t.Fatalf("EnsureStableBinary idempotent failed: target2=%q err=%v", target2, err)
	}
	info2, _ := os.Stat(target)
	if !info2.ModTime().Equal(mod1) {
		t.Fatalf("expected idempotent EnsureStableBinary not to rewrite identical file")
	}

	// Update source binary -> target is atomically updated.
	if err := os.WriteFile(srcBin, []byte("#!/bin/sh\necho v2-updated\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	target3, err := EnsureStableBinary(userHome, mrHome, srcBin)
	if err != nil || target3 != target {
		t.Fatalf("EnsureStableBinary v2 failed: target3=%q err=%v", target3, err)
	}
	gotBytes3, _ := os.ReadFile(target)
	if string(gotBytes3) != "#!/bin/sh\necho v2-updated\n" {
		t.Fatalf("expected updated content, got %q", string(gotBytes3))
	}
}

func buildMinimalPE32Plus(subsystem uint16, securityDirSize uint32) []byte {
	const peOffset = 0x80
	const optOffset = peOffset + 24
	const optSize = 240 // standard PE32+ OptionalHeader size (112 + 16*8)
	buf := make([]byte, optOffset+optSize)

	// DOS header
	buf[0] = 'M'
	buf[1] = 'Z'
	binary.LittleEndian.PutUint32(buf[0x3C:0x40], peOffset)

	// PE signature + COFF header (IMAGE_FILE_MACHINE_AMD64)
	copy(buf[peOffset:peOffset+4], "PE\x00\x00")
	binary.LittleEndian.PutUint16(buf[peOffset+4:peOffset+6], pe.IMAGE_FILE_MACHINE_AMD64)
	binary.LittleEndian.PutUint16(buf[peOffset+20:peOffset+22], optSize)

	// OptionalHeader64
	binary.LittleEndian.PutUint16(buf[optOffset:optOffset+2], 0x020b) // PE32+
	binary.LittleEndian.PutUint16(buf[optOffset+68:optOffset+70], subsystem)
	binary.LittleEndian.PutUint32(buf[optOffset+108:optOffset+112], 16) // NumberOfRvaAndSizes
	// IMAGE_DIRECTORY_ENTRY_SECURITY (index 4 -> offset 112 + 4*8 = 144; Size at +4 = 148)
	binary.LittleEndian.PutUint32(buf[optOffset+148:optOffset+152], securityDirSize)
	return buf
}

func TestPatchWindowsPESubsystemToConsoleAndStageExecutable(t *testing.T) {
	guiPE := buildMinimalPE32Plus(peSubsystemWindowsGUI, 0)
	patched, changed := PatchWindowsPESubsystemToConsole(guiPE)
	if !changed {
		t.Fatalf("expected PatchWindowsPESubsystemToConsole to modify GUI PE")
	}
	peFile, err := pe.NewFile(bytes.NewReader(patched))
	if err != nil {
		t.Fatalf("pe.NewFile failed on patched PE: %v", err)
	}
	oh64, ok := peFile.OptionalHeader.(*pe.OptionalHeader64)
	if !ok {
		t.Fatalf("expected OptionalHeader64, got %T", peFile.OptionalHeader)
	}
	if oh64.Subsystem != peSubsystemWindowsCUI {
		t.Fatalf("patched Subsystem = %d, want %d", oh64.Subsystem, peSubsystemWindowsCUI)
	}

	// Patching an already-CUI binary is a no-op
	if _, changedAgain := PatchWindowsPESubsystemToConsole(patched); changedAgain {
		t.Fatalf("expected second PatchWindowsPESubsystemToConsole call to return changed=false")
	}

	// Signed Authenticode binary (non-zero security directory) must remain untouched
	signedGUI := buildMinimalPE32Plus(peSubsystemWindowsGUI, 512)
	untouched, signedChanged := PatchWindowsPESubsystemToConsole(signedGUI)
	if signedChanged || !bytes.Equal(untouched, signedGUI) {
		t.Fatalf("expected signed PE binary to remain unmodified")
	}

	// stageStableExecutable replaces an existing GUI .exe with a patched CUI .exe, then stays idempotent
	tmpDir := t.TempDir()
	srcExe := filepath.Join(tmpDir, "AgentFlow-windows-amd64.exe")
	dstExe := filepath.Join(tmpDir, "bin", "agent-flow.exe")
	if err := os.WriteFile(srcExe, guiPE, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(dstExe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dstExe, guiPE, 0o755); err != nil {
		t.Fatal(err)
	}

	outPath, err := stageStableExecutable([]string{dstExe}, srcExe, true)
	if err != nil || outPath != dstExe {
		t.Fatalf("stageStableExecutable failed: out=%q err=%v", outPath, err)
	}
	dstData, err := os.ReadFile(dstExe)
	if err != nil {
		t.Fatal(err)
	}
	pf2, err := pe.NewFile(bytes.NewReader(dstData))
	if err != nil {
		t.Fatal(err)
	}
	if pf2.OptionalHeader.(*pe.OptionalHeader64).Subsystem != peSubsystemWindowsCUI {
		t.Fatalf("expected staged .exe to be patched to CUI subsystem")
	}

	info1, _ := os.Stat(dstExe)
	if _, err := stageStableExecutable([]string{dstExe}, srcExe, true); err != nil {
		t.Fatal(err)
	}
	info2, _ := os.Stat(dstExe)
	if !info2.ModTime().Equal(info1.ModTime()) {
		t.Fatalf("expected second stageStableExecutable call to be idempotent without rewriting file")
	}
}

func TestWindowsHookCommandFormattingAndCodeBuddySync(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".codebuddy"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Standard Windows binary path without spaces
	winBin := `C:\Users\alice\.model-reporter\bin\agent-flow.exe`
	results, err := Install(Options{
		BinaryPath: winBin,
		HomeDir:    home,
	})
	if err != nil {
		t.Fatalf("Install Windows path failed: %v", err)
	}
	if len(results) != 5 {
		t.Fatalf("len(results) = %d, want 5", len(results))
	}

	// Claude, WorkBuddy (both .workbuddy and .codebuddy), and Cursor must use forward slashes
	claudeCmd := findMatcherHookCommand(
		readJSONFile(t, filepath.Join(home, ".claude", "settings.json"))["hooks"].(map[string]any)["UserPromptSubmit"].([]any),
		TargetClaude, "UserPromptSubmit",
	)
	if claudeCmd != "C:/Users/alice/.model-reporter/bin/agent-flow.exe hook --agent claude-code --event UserPromptSubmit" {
		t.Fatalf("unexpected Claude Windows cmd: %q", claudeCmd)
	}

	wbCmd := findMatcherHookCommand(
		readJSONFile(t, filepath.Join(home, ".workbuddy", "settings.json"))["hooks"].(map[string]any)["UserPromptSubmit"].([]any),
		TargetWorkBuddy, "UserPromptSubmit",
	)
	cbCmd := findMatcherHookCommand(
		readJSONFile(t, filepath.Join(home, ".codebuddy", "settings.json"))["hooks"].(map[string]any)["UserPromptSubmit"].([]any),
		TargetWorkBuddy, "UserPromptSubmit",
	)
	wantWBCmd := "C:/Users/alice/.model-reporter/bin/agent-flow.exe hook --agent workbuddy --event UserPromptSubmit"
	if wbCmd != wantWBCmd || cbCmd != wantWBCmd {
		t.Fatalf("unexpected WorkBuddy/CodeBuddy Windows cmd: wb=%q cb=%q", wbCmd, cbCmd)
	}

	cursorCmd := findFlatHookCommand(
		readJSONFile(t, filepath.Join(home, ".cursor", "hooks.json"))["hooks"].(map[string]any)["beforeSubmitPrompt"].([]any),
		TargetCursor, "beforeSubmitPrompt",
	)
	if cursorCmd != "C:/Users/alice/.model-reporter/bin/agent-flow.exe hook --agent cursor --event beforeSubmitPrompt" {
		t.Fatalf("unexpected Cursor Windows cmd: %q", cursorCmd)
	}

	// Codex and Antigravity keep Windows backslashes cleanly
	codexCmd := findMatcherHookCommand(
		readJSONFile(t, filepath.Join(home, ".codex", "hooks.json"))["hooks"].(map[string]any)["UserPromptSubmit"].([]any),
		TargetCodex, "UserPromptSubmit",
	)
	if codexCmd != `C:\Users\alice\.model-reporter\bin\agent-flow.exe hook --agent codex --event UserPromptSubmit` {
		t.Fatalf("unexpected Codex Windows cmd: %q", codexCmd)
	}
	agCmd := findFlatHookCommand(
		readJSONFile(t, filepath.Join(home, ".gemini", "config", "hooks.json"))["model-reporter"].(map[string]any)["PreInvocation"].([]any),
		TargetAntigravity, "PreInvocation",
	)
	if agCmd != `C:\Users\alice\.model-reporter\bin\agent-flow.exe hook --agent antigravity --event PreInvocation` {
		t.Fatalf("unexpected Antigravity Windows cmd: %q", agCmd)
	}

	// 2. Spaced Windows binary path: no doubled backslashes, PowerShell wrapper for Cursor
	spacedWinBin := `C:\Users\John Doe\.model-reporter\bin\agent-flow.exe`
	if _, err := Install(Options{
		BinaryPath: spacedWinBin,
		HomeDir:    home,
	}); err != nil {
		t.Fatalf("Install spaced Windows path failed: %v", err)
	}

	spacedClaude := findMatcherHookCommand(
		readJSONFile(t, filepath.Join(home, ".claude", "settings.json"))["hooks"].(map[string]any)["UserPromptSubmit"].([]any),
		TargetClaude, "UserPromptSubmit",
	)
	if spacedClaude != `"C:/Users/John Doe/.model-reporter/bin/agent-flow.exe" hook --agent claude-code --event UserPromptSubmit` {
		t.Fatalf("unexpected spaced Claude cmd: %q", spacedClaude)
	}

	spacedCodex := findMatcherHookCommand(
		readJSONFile(t, filepath.Join(home, ".codex", "hooks.json"))["hooks"].(map[string]any)["UserPromptSubmit"].([]any),
		TargetCodex, "UserPromptSubmit",
	)
	if spacedCodex != `"C:\Users\John Doe\.model-reporter\bin\agent-flow.exe" hook --agent codex --event UserPromptSubmit` {
		t.Fatalf("unexpected spaced Codex cmd: %q", spacedCodex)
	}

	spacedCursor := findFlatHookCommand(
		readJSONFile(t, filepath.Join(home, ".cursor", "hooks.json"))["hooks"].(map[string]any)["beforeSubmitPrompt"].([]any),
		TargetCursor, "beforeSubmitPrompt",
	)
	if !strings.HasPrefix(spacedCursor, "powershell.exe ") || !strings.Contains(spacedCursor, "C:/Users/John Doe/.model-reporter/bin/agent-flow.exe") {
		t.Fatalf("unexpected spaced Cursor cmd: %q", spacedCursor)
	}

	// Doctor recognizes all 5 targets (including PowerShell-wrapped Cursor and spaced Codex)
	items, err := Doctor(Options{HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if !it.Installed {
			t.Fatalf("Doctor reported %s not installed: %+v", it.Target, it)
		}
		paths := ExtractBinaryPathsFromDetail(it.Detail)
		if len(paths) == 0 || strings.Contains(strings.ToLower(paths[0]), "powershell") {
			t.Fatalf("expected Doctor to extract agent-flow binary path for %s, got %v (%q)", it.Target, paths, it.Detail)
		}
	}

	// Removing .workbuddy/settings.json still allows Doctor to detect .codebuddy/settings.json fallback,
	// and Uninstall removes hooks from .codebuddy/settings.json too.
	_ = os.Remove(filepath.Join(home, ".workbuddy", "settings.json"))
	wbDoc, err := Doctor(Options{HomeDir: home, Targets: []Target{TargetWorkBuddy}})
	if err != nil || len(wbDoc) != 1 || !wbDoc[0].Installed || !strings.Contains(wbDoc[0].ConfigPath, ".codebuddy") {
		t.Fatalf("expected Doctor fallback to .codebuddy/settings.json, got %+v err=%v", wbDoc, err)
	}

	unRes, err := Uninstall(Options{HomeDir: home})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range unRes {
		if r.Status != "uninstalled" {
			t.Fatalf("expected uninstalled for %s, got %+v", r.Target, r)
		}
	}
	cbAfter := readJSONFile(t, filepath.Join(home, ".codebuddy", "settings.json"))
	if _, hasHooks := cbAfter["hooks"]; hasHooks {
		t.Fatalf("expected .codebuddy/settings.json hooks removed after uninstall, got %+v", cbAfter)
	}
}

func TestWorkBuddyInternationalEditionAndDualSync(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	// 1. Standalone ~/.workbuddy-ai directory (WorkBuddy AI International)
	intlDir := filepath.Join(home, ".workbuddy-ai")
	if err := os.MkdirAll(intlDir, 0o755); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(i18n.WithLang(i18n.LangZH))

	docs, err := Doctor(Options{HomeDir: home, Targets: []Target{TargetWorkBuddy}})
	if err != nil || len(docs) != 1 {
		t.Fatalf("Doctor failed: docs=%+v err=%v", docs, err)
	}
	if !docs[0].Detected || docs[0].Installed || docs[0].Variant != "国际版" {
		t.Fatalf("unexpected WorkBuddy Intl doctor before install: %+v", docs[0])
	}
	if !strings.Contains(docs[0].ConfigPath, ".workbuddy-ai") {
		t.Fatalf("expected primary ConfigPath in .workbuddy-ai, got %q", docs[0].ConfigPath)
	}

	results, err := Install(Options{
		BinaryPath:      bin,
		HomeDir:         home,
		Targets:         []Target{TargetWorkBuddy},
		RequireDetected: true,
	})
	if err != nil || len(results) != 1 || results[0].Status != "installed" {
		t.Fatalf("Install WorkBuddy Intl failed: res=%+v err=%v", results, err)
	}
	if !strings.Contains(results[0].ConfigPath, ".workbuddy-ai") {
		t.Fatalf("expected installed ConfigPath in .workbuddy-ai, got %q", results[0].ConfigPath)
	}
	if _, err := os.Stat(filepath.Join(home, ".workbuddy", "settings.json")); !os.IsNotExist(err) {
		t.Fatalf("expected domestic .workbuddy/settings.json NOT created when only .workbuddy-ai exists")
	}

	// 2. Dual edition: add domestic .workbuddy & .codebuddy, reinstall & verify all 3 synced + uninstalled
	for _, dir := range []string{filepath.Join(home, ".workbuddy"), filepath.Join(home, ".codebuddy")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := Install(Options{BinaryPath: bin, HomeDir: home, Targets: []Target{TargetWorkBuddy}}); err != nil {
		t.Fatalf("Dual install failed: %v", err)
	}
	docs2, err := Doctor(Options{HomeDir: home, Targets: []Target{TargetWorkBuddy}})
	if err != nil || len(docs2) != 1 {
		t.Fatal(err)
	}
	if !docs2[0].Installed || docs2[0].Variant != "国际版 + 国内版" || len(docs2[0].ConfigPaths) != 3 {
		t.Fatalf("unexpected dual WorkBuddy doctor: %+v", docs2[0])
	}
	restoreEN := i18n.WithLang(i18n.LangEN)
	docsEN, err := Doctor(Options{HomeDir: home, Targets: []Target{TargetWorkBuddy}})
	restoreEN()
	if err != nil || len(docsEN) != 1 || docsEN[0].Variant != "International + Domestic" {
		t.Fatalf("unexpected English WorkBuddy doctor: %+v err=%v", docsEN, err)
	}
	for _, cfg := range []string{
		filepath.Join(home, ".workbuddy-ai", "settings.json"),
		filepath.Join(home, ".workbuddy", "settings.json"),
		filepath.Join(home, ".codebuddy", "settings.json"),
	} {
		parsed := readJSONFile(t, cfg)
		if _, ok := parsed["hooks"]; !ok {
			t.Fatalf("expected hooks written in %s", cfg)
		}
	}

	unRes, err := Uninstall(Options{HomeDir: home, Targets: []Target{TargetWorkBuddy}})
	if err != nil || len(unRes) != 1 || unRes[0].Status != "uninstalled" {
		t.Fatalf("Dual uninstall failed: %+v err=%v", unRes, err)
	}
	for _, cfg := range []string{
		filepath.Join(home, ".workbuddy-ai", "settings.json"),
		filepath.Join(home, ".workbuddy", "settings.json"),
		filepath.Join(home, ".codebuddy", "settings.json"),
	} {
		parsed := readJSONFile(t, cfg)
		if _, ok := parsed["hooks"]; ok {
			t.Fatalf("expected hooks removed from %s after uninstall, got %+v", cfg, parsed)
		}
	}
}

func TestFreshWorkBuddyIntlAppDetectionBeforeConfigExists(t *testing.T) {
	home := t.TempDir()
	appsDir := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	// Simulate WorkBuddy AI desktop app installed before ~/.workbuddy-ai exists.
	appBundle := filepath.Join(appsDir, "WorkBuddy AI.app", "Contents", "MacOS")
	if err := os.MkdirAll(appBundle, 0o755); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(i18n.WithLang(i18n.LangZH))

	items, err := Doctor(Options{
		HomeDir:       home,
		Targets:       []Target{TargetWorkBuddy, TargetCursor},
		AppSearchDirs: []string{appsDir},
	})
	if err != nil || len(items) != 2 {
		t.Fatalf("Doctor failed: items=%+v err=%v", items, err)
	}
	wb := items[0]
	if !wb.Detected || wb.Variant != "国际版" || !strings.Contains(wb.AppPath, "WorkBuddy AI.app") {
		t.Fatalf("expected WorkBuddy AI app detected as 国际版, got %+v", wb)
	}
	if !strings.Contains(wb.ConfigPath, ".workbuddy-ai") {
		t.Fatalf("expected ConfigPath to default to .workbuddy-ai for WorkBuddy AI app, got %q", wb.ConfigPath)
	}
	cursor := items[1]
	if cursor.Detected {
		t.Fatalf("expected undetected Cursor when neither app nor config exists, got %+v", cursor)
	}

	// RequireDetected allows WorkBuddy AI while blocking undetected Cursor.
	if _, err := Install(Options{
		BinaryPath:      bin,
		HomeDir:         home,
		Targets:         []Target{TargetCursor},
		AppSearchDirs:   []string{appsDir},
		RequireDetected: true,
	}); err == nil {
		t.Fatalf("expected RequireDetected install on undetected Cursor to fail")
	}

	res, err := Install(Options{
		BinaryPath:      bin,
		HomeDir:         home,
		Targets:         []Target{TargetWorkBuddy},
		AppSearchDirs:   []string{appsDir},
		RequireDetected: true,
	})
	if err != nil || len(res) != 1 || res[0].Status != "installed" || !strings.Contains(res[0].ConfigPath, ".workbuddy-ai") {
		t.Fatalf("expected WorkBuddy AI install into .workbuddy-ai, got res=%+v err=%v", res, err)
	}
}

func TestResolveTargetOverrideAndEnvDetection(t *testing.T) {
	home := t.TempDir()
	customCfgDir := filepath.Join(t.TempDir(), "custom-wb-config")
	if err := os.MkdirAll(customCfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	customExe := createDummyBinary(t, t.TempDir(), "WorkBuddy AI.exe")

	// Passing config dir in rawConfigPath resolves to <dir>/settings.json
	ov1, err := ResolveTargetOverride(TargetWorkBuddy, home, customExe, customCfgDir)
	if err != nil {
		t.Fatalf("ResolveTargetOverride failed: %v", err)
	}
	if ov1.AppPath != customExe || ov1.ConfigPath != filepath.Join(customCfgDir, "settings.json") {
		t.Fatalf("unexpected resolved override: %+v", ov1)
	}

	// Smart auto-classification when user swaps app/config into the other field
	ov2, err := ResolveTargetOverride(TargetWorkBuddy, home, customCfgDir, customExe)
	if err != nil {
		t.Fatalf("ResolveTargetOverride swapped failed: %v", err)
	}
	if ov2.AppPath != customExe {
		t.Fatalf("expected swapped app path auto-classified, got %+v", ov2)
	}

	// Env var overrides (CLAUDE_CONFIG_DIR, CODEX_HOME, WORKBUDDY_CONFIG_DIR)
	envClaude := filepath.Join(t.TempDir(), "claude-env")
	envCodex := filepath.Join(t.TempDir(), "codex-env")
	envWB := filepath.Join(t.TempDir(), "wb-env")
	for _, d := range []string{envClaude, envCodex, envWB} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")
	res, err := Install(Options{
		BinaryPath: bin,
		HomeDir:    home,
		Targets:    []Target{TargetClaude, TargetCodex, TargetWorkBuddy},
		RequireDetected: true,
		Env: map[string]string{
			"CLAUDE_CONFIG_DIR":    envClaude,
			"CODEX_HOME":           envCodex,
			"WORKBUDDY_CONFIG_DIR": envWB,
		},
	})
	if err != nil {
		t.Fatalf("Install with env overrides failed: %v", err)
	}
	if res[0].ConfigPath != filepath.Join(envClaude, "settings.json") ||
		res[1].ConfigPath != filepath.Join(envCodex, "hooks.json") ||
		res[2].ConfigPath != filepath.Join(envWB, "settings.json") {
		t.Fatalf("unexpected env override config paths: %+v", res)
	}
}

func TestEnsureCodexHooksFeatureEnabled(t *testing.T) {
	dir := t.TempDir()
	tomlPath := filepath.Join(dir, "config.toml")

	// 1. Creates missing config.toml with [features]\ncodex_hooks = true
	changed, err := ensureCodexHooksFeatureEnabled(tomlPath, false)
	if err != nil || !changed {
		t.Fatalf("fresh ensureCodexHooksFeatureEnabled failed: changed=%v err=%v", changed, err)
	}
	raw, _ := os.ReadFile(tomlPath)
	if !strings.Contains(string(raw), "[features]") || !strings.Contains(string(raw), "codex_hooks = true") {
		t.Fatalf("unexpected fresh config.toml:\n%s", string(raw))
	}

	// 2. Idempotent when codex_hooks = true already exists
	changed2, err := ensureCodexHooksFeatureEnabled(tomlPath, false)
	if err != nil || changed2 {
		t.Fatalf("expected idempotent call, got changed=%v err=%v", changed2, err)
	}

	// 3. Existing [features] with codex_hooks = false -> flips to true and preserves other lines
	seedFalse := "model = \"gpt-5-codex\"\n\n[features]\nmemories = true\ncodex_hooks = false\n\n[other]\nk = 1\n"
	if err := os.WriteFile(tomlPath, []byte(seedFalse), 0o644); err != nil {
		t.Fatal(err)
	}
	changed3, err := ensureCodexHooksFeatureEnabled(tomlPath, false)
	if err != nil || !changed3 {
		t.Fatalf("flip codex_hooks=false failed: changed=%v err=%v", changed3, err)
	}
	raw3, _ := os.ReadFile(tomlPath)
	if !strings.Contains(string(raw3), "memories = true") || !strings.Contains(string(raw3), "codex_hooks = true") || !strings.Contains(string(raw3), "[other]") {
		t.Fatalf("unexpected updated config.toml:\n%s", string(raw3))
	}

	// 4. Existing [features] with hooks = true -> no-op
	seedHooks := "[features]\nhooks = true\n"
	if err := os.WriteFile(tomlPath, []byte(seedHooks), 0o644); err != nil {
		t.Fatal(err)
	}
	changed4, err := ensureCodexHooksFeatureEnabled(tomlPath, false)
	if err != nil || changed4 {
		t.Fatalf("expected hooks=true preserved without change, got changed=%v err=%v", changed4, err)
	}

	// 5. Existing config without [features] -> appends [features]\ncodex_hooks = true
	seedNoFeatures := "model = \"gpt-5-codex\"\n"
	if err := os.WriteFile(tomlPath, []byte(seedNoFeatures), 0o644); err != nil {
		t.Fatal(err)
	}
	changed5, err := ensureCodexHooksFeatureEnabled(tomlPath, false)
	if err != nil || !changed5 {
		t.Fatalf("append [features] failed: changed=%v err=%v", changed5, err)
	}
	raw5, _ := os.ReadFile(tomlPath)
	if !strings.Contains(string(raw5), "model = \"gpt-5-codex\"") || !strings.Contains(string(raw5), "[features]\ncodex_hooks = true") {
		t.Fatalf("unexpected appended config.toml:\n%s", string(raw5))
	}
}

func TestDoctorSkipAppDiscoveryPreservesHookAndEnvDetection(t *testing.T) {
	home := t.TempDir()
	envCodex := filepath.Join(t.TempDir(), "codex-env")
	if err := os.MkdirAll(envCodex, 0o755); err != nil {
		t.Fatal(err)
	}
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")
	envMap := map[string]string{"CODEX_HOME": envCodex}

	if _, err := Install(Options{
		BinaryPath: bin,
		HomeDir:    home,
		Targets:    []Target{TargetCodex},
		Env:        envMap,
	}); err != nil {
		t.Fatalf("Install failed: %v", err)
	}

	items, err := Doctor(Options{
		HomeDir:          home,
		Targets:          []Target{TargetCodex, TargetClaude},
		EnableDiscovery:  true,
		SkipAppDiscovery: true,
		Env:              envMap,
	})
	if err != nil {
		t.Fatalf("Doctor with SkipAppDiscovery failed: %v", err)
	}
	if len(items) != 2 || !items[0].Installed || items[0].ConfigPath != filepath.Join(envCodex, "hooks.json") {
		t.Fatalf("expected codex hook detected cleanly with SkipAppDiscovery=true, got %+v", items)
	}
	if items[0].AppPath != "" || items[1].AppPath != "" {
		t.Fatalf("expected no app discovery when SkipAppDiscovery=true, got %+v", items)
	}
}

func TestErrTargetNotDetectedBilingual(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-flow")

	t.Cleanup(i18n.WithLang(i18n.LangZH))
	_, errZH := Install(Options{
		BinaryPath:      bin,
		HomeDir:         home,
		Targets:         []Target{TargetCursor},
		RequireDetected: true,
	})
	if !errors.Is(errZH, ErrTargetNotDetected) || !strings.Contains(errZH.Error(), "未检测到") {
		t.Fatalf("expected zh ErrTargetNotDetected, got %v", errZH)
	}

	restoreEN := i18n.WithLang(i18n.LangEN)
	defer restoreEN()
	_, errEN := Install(Options{
		BinaryPath:      bin,
		HomeDir:         home,
		Targets:         []Target{TargetCursor},
		RequireDetected: true,
	})
	if !errors.Is(errEN, ErrTargetNotDetected) || !strings.Contains(errEN.Error(), "No application or config directory detected") {
		t.Fatalf("expected en ErrTargetNotDetected, got %v", errEN)
	}
}
