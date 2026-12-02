package installer

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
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
	bin := createDummyBinary(t, t.TempDir(), "agent-reporter")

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
	bin := createDummyBinary(t, t.TempDir(), "agent-reporter")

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
	bin1 := createDummyBinary(t, binDir, "agent-reporter")
	bin2 := createDummyBinary(t, binDir, "v2/agent-reporter")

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
	bin := createDummyBinary(t, t.TempDir(), "agent-reporter")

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
	if !items[0].Installed || !strings.Contains(items[0].Detail, "binary not found") {
		t.Errorf("codex missing binary warning expected, got: %+v", items[0])
	}
}

func TestUninstallPreservesUserConfig(t *testing.T) {
	home := t.TempDir()
	bin := createDummyBinary(t, t.TempDir(), "agent-reporter")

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
	bin := createDummyBinary(t, t.TempDir(), "agent-reporter")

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
	bin := createDummyBinary(t, filepath.Join(t.TempDir(), "my tools"), "agent-reporter")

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
		if strings.Contains(it.Detail, "binary not found") {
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
