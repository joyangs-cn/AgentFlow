package installer

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func setHermeticMCPEnv(t *testing.T) {
	t.Helper()
	t.Setenv("PATH", t.TempDir())
	for _, key := range []string{
		"CLAUDE_CONFIG_DIR",
		"CODEX_HOME",
		"ANTIGRAVITY_CONFIG_DIR",
		"GEMINI_CONFIG_DIR",
		"CURSOR_CONFIG_DIR",
		"WORKBUDDY_CONFIG_DIR",
		"CODEBUDDY_CONFIG_DIR",
	} {
		t.Setenv(key, "")
	}
}

func assertMode0600(t *testing.T, path string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		return
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 permissions on %s, got %#o", path, perm)
	}
}

func TestMCPInstallStatusUninstallAllTargets(t *testing.T) {
	setHermeticMCPEnv(t)
	home := t.TempDir()

	for _, dir := range []string{
		filepath.Join(home, ".claude", "projects"),
		filepath.Join(home, ".codex", "sessions"),
		filepath.Join(home, ".gemini", "config"),
		filepath.Join(home, ".gemini", "antigravity-cli"),
		filepath.Join(home, ".cursor", "projects"),
		filepath.Join(home, ".workbuddy"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	opts := MCPOptions{
		HomeDir:          home,
		Targets:          AllTargets(),
		Endpoint:         BuildMCPEndpoint("https://flow.example.com"),
		APIKey:           "mr_pat_test_123",
		RequireDetected:  true,
		EnableDiscovery:  false,
		SkipAppDiscovery: true,
	}

	results, err := InstallMCP(opts)
	if err != nil {
		t.Fatalf("InstallMCP failed: %v", err)
	}
	if len(results) != 5 {
		t.Fatalf("expected 5 install results, got %d", len(results))
	}
	for _, r := range results {
		if r.Status != "installed" {
			t.Fatalf("expected installed status for %s, got %+v", r.Target, r)
		}
		assertMode0600(t, r.ConfigPath)
	}

	// Verify per-tool schemas.
	readJSON := func(p string) map[string]any {
		raw, rErr := os.ReadFile(p)
		if rErr != nil {
			t.Fatalf("read %s: %v", p, rErr)
		}
		var out map[string]any
		if uErr := json.Unmarshal(raw, &out); uErr != nil {
			t.Fatalf("unmarshal %s: %v", p, uErr)
		}
		return out
	}

	claudeObj := readJSON(filepath.Join(home, ".claude.json"))
	claudeEntry := claudeObj["mcpServers"].(map[string]any)[MCPServerName].(map[string]any)
	if claudeEntry["type"] != "http" || claudeEntry["url"] != "https://flow.example.com/mcp" {
		t.Fatalf("unexpected claude entry: %+v", claudeEntry)
	}
	if claudeEntry["headers"].(map[string]any)["Authorization"] != "Bearer mr_pat_test_123" {
		t.Fatalf("unexpected claude headers: %+v", claudeEntry)
	}

	agObj := readJSON(filepath.Join(home, ".gemini", "config", "mcp_config.json"))
	agEntry := agObj["mcpServers"].(map[string]any)[MCPServerName].(map[string]any)
	if agEntry["serverUrl"] != "https://flow.example.com/mcp" {
		t.Fatalf("unexpected antigravity entry: %+v", agEntry)
	}
	if _, hasURL := agEntry["url"]; hasURL {
		t.Fatalf("antigravity entry should use serverUrl instead of url: %+v", agEntry)
	}

	cursorObj := readJSON(filepath.Join(home, ".cursor", "mcp.json"))
	cursorEntry := cursorObj["mcpServers"].(map[string]any)[MCPServerName].(map[string]any)
	if cursorEntry["url"] != "https://flow.example.com/mcp" {
		t.Fatalf("unexpected cursor entry: %+v", cursorEntry)
	}

	wbObj := readJSON(filepath.Join(home, ".workbuddy", "mcp.json"))
	wbEntry := wbObj["mcpServers"].(map[string]any)[MCPServerName].(map[string]any)
	if wbEntry["type"] != "http" || wbEntry["url"] != "https://flow.example.com/mcp" {
		t.Fatalf("unexpected workbuddy entry: %+v", wbEntry)
	}

	codexRaw, err := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	codexStr := string(codexRaw)
	if !strings.Contains(codexStr, "[mcp_servers.agentflow]") ||
		!strings.Contains(codexStr, `url = "https://flow.example.com/mcp"`) ||
		!strings.Contains(codexStr, `http_headers = { "Authorization" = "Bearer mr_pat_test_123" }`) {
		t.Fatalf("unexpected codex config.toml:\n%s", codexStr)
	}

	// Idempotent second install -> unchanged.
	again, err := InstallMCP(opts)
	if err != nil {
		t.Fatalf("second InstallMCP failed: %v", err)
	}
	for _, r := range again {
		if r.Status != "unchanged" {
			t.Fatalf("expected unchanged on second install for %s, got %+v", r.Target, r)
		}
	}

	// Rotate key -> updated with 0600 backup files.
	opts.APIKey = "mr_pat_test_456"
	updated, err := InstallMCP(opts)
	if err != nil {
		t.Fatalf("token rotate InstallMCP failed: %v", err)
	}
	for _, r := range updated {
		if r.Status != "updated" || r.BackupPath == "" {
			t.Fatalf("expected updated with BackupPath for %s, got %+v", r.Target, r)
		}
		assertMode0600(t, r.ConfigPath)
		assertMode0600(t, r.BackupPath)
	}

	statuses, err := MCPStatus(opts)
	if err != nil {
		t.Fatalf("MCPStatus failed: %v", err)
	}
	for _, st := range statuses {
		if !st.Installed || st.Status != MCPStatusConfigured || !st.TokenMatches || st.ConfiguredURL != "https://flow.example.com/mcp" {
			t.Fatalf("unexpected status for %s: %+v", st.Target, st)
		}
	}

	// Uninstall all targets.
	removed, err := UninstallMCP(opts)
	if err != nil {
		t.Fatalf("UninstallMCP failed: %v", err)
	}
	for _, r := range removed {
		if r.Status != "uninstalled" {
			t.Fatalf("expected uninstalled for %s, got %+v", r.Target, r)
		}
	}

	postStatuses, err := MCPStatus(opts)
	if err != nil {
		t.Fatalf("post-uninstall MCPStatus failed: %v", err)
	}
	for _, st := range postStatuses {
		if st.Installed || st.Status != MCPStatusNotInstalled {
			t.Fatalf("expected not_installed for %s, got %+v", st.Target, st)
		}
	}
}

func TestMCPWorkBuddyMultiEdition(t *testing.T) {
	setHermeticMCPEnv(t)
	home := t.TempDir()

	for _, dir := range []string{".workbuddy", ".workbuddy-ai", ".codebuddy"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	opts := MCPOptions{
		HomeDir:          home,
		Targets:          []Target{TargetWorkBuddy},
		Endpoint:         "https://flow.example.com/mcp",
		APIKey:           "mr_pat_wb_1",
		EnableDiscovery:  false,
		SkipAppDiscovery: true,
	}
	if _, err := InstallMCP(opts); err != nil {
		t.Fatalf("InstallMCP workbuddy failed: %v", err)
	}

	expectedFiles := []string{
		filepath.Join(home, ".workbuddy", "mcp.json"),
		filepath.Join(home, ".workbuddy-ai", "mcp.json"),
		filepath.Join(home, ".codebuddy", ".mcp.json"),
	}
	for _, p := range expectedFiles {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("expected multi-edition MCP file %s: %v", p, err)
		}
	}

	// Removing one edition's file while its dir remains makes status outdated.
	if err := os.Remove(filepath.Join(home, ".workbuddy-ai", "mcp.json")); err != nil {
		t.Fatal(err)
	}
	statuses, err := MCPStatus(opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(statuses) != 1 || statuses[0].Status != MCPStatusOutdated || len(statuses[0].ConfigPaths) != 3 {
		t.Fatalf("expected outdated across 3 editions, got %+v", statuses)
	}
}

func TestMCPAntigravitySymlinkPreserved(t *testing.T) {
	setHermeticMCPEnv(t)
	home := t.TempDir()

	cfgDir := filepath.Join(home, ".gemini", "config")
	agDir := filepath.Join(home, ".gemini", "antigravity")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(agDir, 0o755); err != nil {
		t.Fatal(err)
	}
	realFile := filepath.Join(cfgDir, "mcp_config.json")
	if err := os.WriteFile(realFile, []byte(`{"mcpServers":{"other":{"serverUrl":"http://localhost:9000"}}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(agDir, "mcp_config.json")
	if err := os.Symlink(filepath.Join("..", "config", "mcp_config.json"), linkPath); err != nil {
		t.Skipf("symlinks unsupported here: %v", err)
	}

	opts := MCPOptions{
		HomeDir:          home,
		Targets:          []Target{TargetAntigravity},
		Endpoint:         "https://flow.example.com",
		APIKey:           "mr_pat_ag_sym",
		EnableDiscovery:  false,
		SkipAppDiscovery: true,
	}
	res, err := InstallMCP(opts)
	if err != nil {
		t.Fatalf("InstallMCP antigravity symlink failed: %v", err)
	}
	if len(res) != 1 || res[0].Status != "updated" {
		t.Fatalf("unexpected result: %+v", res)
	}

	// Ensure symlink was NOT replaced by a regular file.
	linfo, err := os.Lstat(linkPath)
	if err != nil || linfo.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected symlink preserved at %s (err=%v mode=%v)", linkPath, err, linfo)
	}

	raw, err := os.ReadFile(realFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"other"`) || !strings.Contains(string(raw), `"agentflow"`) {
		t.Fatalf("expected merged mcpServers in %s, got:\n%s", realFile, string(raw))
	}
	assertMode0600(t, realFile+".bak")
}

func TestMCPCodexLosslessTOML(t *testing.T) {
	setHermeticMCPEnv(t)
	home := t.TempDir()
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	tomlPath := filepath.Join(codexDir, "config.toml")
	initial := strings.Join([]string{
		"# Top comment preserved",
		"[features]",
		"multiline = true",
		"",
		"[mcp_servers.other]",
		`url = "https://other.local/mcp"`,
		"",
		"[mcp_servers.agent-flow]",
		`url = "https://old.example.com/mcp"`,
		"",
		"[mcp_servers.agent-flow.http_headers]",
		`Authorization = "Bearer old_tok"`,
		"",
		"[[projects]]",
		`path = "/tmp/demo"`,
		"",
	}, "\r\n")
	if err := os.WriteFile(tomlPath, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	opts := MCPOptions{
		HomeDir:          home,
		Targets:          []Target{TargetCodex},
		Endpoint:         BuildMCPEndpoint("https://flow.example.com"),
		APIKey:           "mr_pat_new_tok",
		EnableDiscovery:  false,
		SkipAppDiscovery: true,
	}

	// Legacy section must be detected as outdated.
	st, err := MCPStatus(opts)
	if err != nil || len(st) != 1 || !st[0].Installed || st[0].ServerName != LegacyMCPServerName || st[0].Status != MCPStatusOutdated {
		t.Fatalf("expected outdated legacy agent-flow status, got %+v (err=%v)", st, err)
	}

	if _, err := InstallMCP(opts); err != nil {
		t.Fatalf("InstallMCP codex failed: %v", err)
	}
	rawAfterInstall, err := os.ReadFile(tomlPath)
	if err != nil {
		t.Fatal(err)
	}
	afterStr := string(rawAfterInstall)
	if !strings.Contains(afterStr, "\r\n") {
		t.Fatalf("expected CRLF preserved in config.toml")
	}
	for _, want := range []string{
		"# Top comment preserved",
		"[features]",
		"multiline = true",
		"[mcp_servers.other]",
		"[mcp_servers.agentflow]",
		`url = "https://flow.example.com/mcp"`,
		`http_headers = { "Authorization" = "Bearer mr_pat_new_tok" }`,
		"[[projects]]",
		`path = "/tmp/demo"`,
	} {
		if !strings.Contains(afterStr, want) {
			t.Fatalf("missing %q after install:\n%s", want, afterStr)
		}
	}
	if strings.Contains(afterStr, "agent-flow") {
		t.Fatalf("legacy agent-flow section should be removed:\n%s", afterStr)
	}

	// Clearing APIKey must rewrite to remove stale http_headers.
	noKeyOpts := opts
	noKeyOpts.APIKey = ""
	noKeyRes, err := InstallMCP(noKeyOpts)
	if err != nil || noKeyRes[0].Status != "updated" {
		t.Fatalf("expected updated when clearing APIKey, got %+v (err=%v)", noKeyRes, err)
	}
	rawNoKey, _ := os.ReadFile(tomlPath)
	if strings.Contains(string(rawNoKey), "Authorization") {
		t.Fatalf("expected Authorization header removed when APIKey cleared:\n%s", string(rawNoKey))
	}

	// Uninstalling must keep unrelated sections and array-of-tables [[projects]].
	if _, err := UninstallMCP(opts); err != nil {
		t.Fatalf("UninstallMCP codex failed: %v", err)
	}
	rawRemoved, _ := os.ReadFile(tomlPath)
	remStr := string(rawRemoved)
	if strings.Contains(remStr, "agentflow") {
		t.Fatalf("expected agentflow section removed:\n%s", remStr)
	}
	for _, want := range []string{"# Top comment preserved", "[features]", "[mcp_servers.other]", "[[projects]]", `path = "/tmp/demo"`} {
		if !strings.Contains(remStr, want) {
			t.Fatalf("missing %q after uninstall:\n%s", want, remStr)
		}
	}
}

func TestMCPSyncInstalledAndGuards(t *testing.T) {
	setHermeticMCPEnv(t)
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}

	baseOpts := MCPOptions{
		HomeDir:          home,
		Endpoint:         "https://flow.example.com",
		APIKey:           "mr_pat_old",
		EnableDiscovery:  false,
		SkipAppDiscovery: true,
	}

	// Install ONLY for claude-code initially.
	claudeOpts := baseOpts
	claudeOpts.Targets = []Target{TargetClaude}
	if _, err := InstallMCP(claudeOpts); err != nil {
		t.Fatalf("initial InstallMCP claude failed: %v", err)
	}

	// SyncInstalledMCP across all targets with new token updates claude-code ONLY and skips codex.
	syncOpts := baseOpts
	syncOpts.Targets = AllTargets()
	syncOpts.APIKey = "mr_pat_rotated"
	synced, err := SyncInstalledMCP(syncOpts)
	if err != nil {
		t.Fatalf("SyncInstalledMCP failed: %v", err)
	}
	if len(synced) != 1 || synced[0].Target != TargetClaude || synced[0].Status != "updated" {
		t.Fatalf("expected only claude-code synced, got %+v", synced)
	}
	if _, err := os.Stat(filepath.Join(home, ".codex", "config.toml")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected unconfigured codex config.toml untouched, got err=%v", err)
	}

	// RequireDetected rejects absent cursor.
	guardOpts := baseOpts
	guardOpts.Targets = []Target{TargetCursor}
	guardOpts.RequireDetected = true
	if _, err := InstallMCP(guardOpts); !errors.Is(err, ErrTargetNotDetected) {
		t.Fatalf("expected ErrTargetNotDetected for absent cursor, got %v", err)
	}

	// DryRun does not write file even when RequireDetected=false.
	dryOpts := baseOpts
	dryOpts.Targets = []Target{TargetCursor}
	dryOpts.RequireDetected = false
	dryOpts.DryRun = true
	dryRes, err := InstallMCP(dryOpts)
	if err != nil || len(dryRes) != 1 || dryRes[0].Status != "dry-run" {
		t.Fatalf("expected dry-run result, got %+v (err=%v)", dryRes, err)
	}
	if _, err := os.Stat(filepath.Join(home, ".cursor", "mcp.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dry-run must not write cursor mcp.json, got err=%v", err)
	}
}
