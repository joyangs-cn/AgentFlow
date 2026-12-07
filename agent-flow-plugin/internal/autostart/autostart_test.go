package autostart

import (
	"os"
	"runtime"
	"strings"
	"testing"
)

func TestRenderLaunchAgentPlist(t *testing.T) {
	plist, err := RenderLaunchAgentPlist("/Applications/AgentFlow.app/Contents/MacOS/AgentFlow", []string{"--url", "http://127.0.0.1:18765&foo=1"})
	if err != nil {
		t.Fatalf("RenderLaunchAgentPlist failed: %v", err)
	}
	checks := []string{
		"<key>Label</key>",
		"<string>cn.modelpk.agent-flow</string>",
		"<key>ProgramArguments</key>",
		"<string>/Applications/AgentFlow.app/Contents/MacOS/AgentFlow</string>",
		"<string>--url</string>",
		"<string>http://127.0.0.1:18765&amp;foo=1</string>",
		"<key>RunAtLoad</key>",
		"<true/>",
	}
	for _, want := range checks {
		if !strings.Contains(plist, want) {
			t.Errorf("plist missing %q:\n%s", want, plist)
		}
	}
}

func TestRenderDesktopEntry(t *testing.T) {
	entry, err := RenderDesktopEntry("/usr/local/bin/agent reporter", []string{"gui", "--tray"})
	if err != nil {
		t.Fatalf("RenderDesktopEntry failed: %v", err)
	}
	if !strings.Contains(entry, `Exec="/usr/local/bin/agent reporter" gui --tray`) {
		t.Fatalf("unexpected Exec line in desktop entry:\n%s", entry)
	}
	if !strings.Contains(entry, "X-GNOME-Autostart-enabled=true") {
		t.Fatalf("desktop entry missing X-GNOME-Autostart-enabled=true:\n%s", entry)
	}
}

func TestFormatWindowsCommand(t *testing.T) {
	got := FormatWindowsCommand(`C:\Program Files\ModelReporter\agent-flow-gui.exe`, []string{"--tray", `hello "world"`})
	want := `"C:\Program Files\ModelReporter\agent-flow-gui.exe" --tray "hello \"world\""`
	if got != want {
		t.Fatalf("FormatWindowsCommand = %q, want %q", got, want)
	}
}

func TestSetEnabledRejectsEmptyLaunchCommand(t *testing.T) {
	home := t.TempDir()
	if err := SetEnabled(home, "   ", nil, true); err == nil {
		t.Fatal("expected error for empty launchCommand when enabling")
	}
}

func TestEnableDisableLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows autostart writes to HKCU Run registry; skipping live mutation in unit test")
	}
	home := t.TempDir()
	if IsEnabled(home) {
		t.Fatal("expected autostart to be disabled initially")
	}

	if err := SetEnabled(home, "/Applications/AgentFlow.app/Contents/MacOS/AgentFlow", []string{"--headless"}, true); err != nil {
		t.Fatalf("SetEnabled(true) failed: %v", err)
	}
	if !IsEnabled(home) {
		t.Fatal("expected autostart to be enabled after SetEnabled(true)")
	}

	var targetPath string
	if runtime.GOOS == "darwin" {
		targetPath = LaunchAgentPath(home)
	} else {
		targetPath = DesktopEntryPath(home)
	}
	data, err := os.ReadFile(targetPath)
	if err != nil {
		t.Fatalf("failed reading autostart file %s: %v", targetPath, err)
	}
	if !strings.Contains(string(data), "AgentFlow") {
		t.Fatalf("unexpected autostart file contents:\n%s", string(data))
	}

	if err := SetEnabled(home, "", nil, false); err != nil {
		t.Fatalf("SetEnabled(false) failed: %v", err)
	}
	if IsEnabled(home) {
		t.Fatal("expected autostart to be disabled after SetEnabled(false)")
	}
	// Idempotent disable when already absent.
	if err := SetEnabled(home, "", nil, false); err != nil {
		t.Fatalf("idempotent SetEnabled(false) failed: %v", err)
	}
}
