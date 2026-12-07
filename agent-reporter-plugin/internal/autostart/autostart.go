package autostart

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	// LaunchAgentLabel is the macOS LaunchAgent label for AgentReporter.
	LaunchAgentLabel = "cn.modelpk.agent-reporter"
	// LaunchAgentFileName is the plist filename under ~/Library/LaunchAgents.
	LaunchAgentFileName = "cn.modelpk.agent-reporter.plist"
	// DesktopEntryFileName is the XDG autostart desktop entry filename.
	DesktopEntryFileName = "agent-reporter.desktop"
	// WindowsRunValueName is the HKCU Run registry value name.
	WindowsRunValueName = "AgentReporter"
	windowsRunKeyPath   = `Software\Microsoft\Windows\CurrentVersion\Run`
)

// IsEnabled reports whether autostart is currently configured for the current OS.
func IsEnabled(userHome string) bool {
	home, err := resolveUserHome(userHome)
	if err != nil {
		return false
	}
	return isEnabled(home)
}

// SetEnabled enables or disables autostart for launchCommand with args.
func SetEnabled(userHome, launchCommand string, args []string, enable bool) error {
	home, err := resolveUserHome(userHome)
	if err != nil {
		return err
	}
	cmd := strings.TrimSpace(launchCommand)
	if enable && cmd == "" {
		return errors.New("launchCommand must not be empty when enabling autostart")
	}
	return setEnabled(home, cmd, args, enable)
}

func resolveUserHome(userHome string) (string, error) {
	if trimmed := strings.TrimSpace(userHome); trimmed != "" {
		return filepath.Clean(trimmed), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Clean(home), nil
}

// LaunchAgentPath returns the macOS LaunchAgent plist path for a given user home directory.
func LaunchAgentPath(userHome string) string {
	return filepath.Join(userHome, "Library", "LaunchAgents", LaunchAgentFileName)
}

// DesktopEntryPath returns the XDG autostart .desktop path for a given user home directory.
func DesktopEntryPath(userHome string) string {
	return filepath.Join(userHome, ".config", "autostart", DesktopEntryFileName)
}

// RenderLaunchAgentPlist renders a valid macOS LaunchAgent XML plist.
func RenderLaunchAgentPlist(launchCommand string, args []string) (string, error) {
	if strings.TrimSpace(launchCommand) == "" {
		return "", errors.New("launchCommand must not be empty")
	}
	programArgs := make([]string, 0, 1+len(args))
	programArgs = append(programArgs, launchCommand)
	programArgs = append(programArgs, args...)

	var buf bytes.Buffer
	buf.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n")
	buf.WriteString("<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n")
	buf.WriteString("<plist version=\"1.0\">\n")
	buf.WriteString("<dict>\n")
	buf.WriteString("  <key>Label</key>\n")
	buf.WriteString("  <string>")
	if err := xml.EscapeText(&buf, []byte(LaunchAgentLabel)); err != nil {
		return "", err
	}
	buf.WriteString("</string>\n")
	buf.WriteString("  <key>ProgramArguments</key>\n")
	buf.WriteString("  <array>\n")
	for _, arg := range programArgs {
		buf.WriteString("    <string>")
		if err := xml.EscapeText(&buf, []byte(arg)); err != nil {
			return "", err
		}
		buf.WriteString("</string>\n")
	}
	buf.WriteString("  </array>\n")
	buf.WriteString("  <key>RunAtLoad</key>\n")
	buf.WriteString("  <true/>\n")
	buf.WriteString("  <key>KeepAlive</key>\n")
	buf.WriteString("  <false/>\n")
	buf.WriteString("</dict>\n")
	buf.WriteString("</plist>\n")
	return buf.String(), nil
}

// RenderDesktopEntry renders an XDG autostart .desktop file.
func RenderDesktopEntry(launchCommand string, args []string) (string, error) {
	if strings.TrimSpace(launchCommand) == "" {
		return "", errors.New("launchCommand must not be empty")
	}
	parts := make([]string, 0, 1+len(args))
	parts = append(parts, quoteDesktopArg(launchCommand))
	for _, arg := range args {
		parts = append(parts, quoteDesktopArg(arg))
	}
	execLine := strings.Join(parts, " ")
	return fmt.Sprintf("[Desktop Entry]\nType=Application\nName=AgentReporter\nComment=ModelReporter Local Agent Reporter\nExec=%s\nTerminal=false\nX-GNOME-Autostart-enabled=true\n", execLine), nil
}

// FormatWindowsCommand formats launchCommand and args for the HKCU Run registry value.
func FormatWindowsCommand(launchCommand string, args []string) string {
	parts := make([]string, 0, 1+len(args))
	parts = append(parts, quoteWindowsCommandPart(launchCommand))
	for _, arg := range args {
		parts = append(parts, quoteWindowsArg(arg))
	}
	return strings.Join(parts, " ")
}

func quoteWindowsCommandPart(s string) string {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return `""`
	}
	if strings.HasPrefix(trimmed, `"`) && strings.HasSuffix(trimmed, `"`) && len(trimmed) >= 2 {
		return trimmed
	}
	return `"` + strings.ReplaceAll(trimmed, `"`, `\"`) + `"`
}

func quoteWindowsArg(s string) string {
	if s == "" {
		return `""`
	}
	if !strings.ContainsAny(s, " \t\n\v\"") {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	backslashes := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '\\' {
			backslashes++
			continue
		}
		if c == '"' {
			b.WriteString(strings.Repeat(`\`, backslashes*2+1))
			b.WriteByte('"')
			backslashes = 0
			continue
		}
		if backslashes > 0 {
			b.WriteString(strings.Repeat(`\`, backslashes))
			backslashes = 0
		}
		b.WriteByte(c)
	}
	if backslashes > 0 {
		b.WriteString(strings.Repeat(`\`, backslashes*2))
	}
	b.WriteByte('"')
	return b.String()
}

func quoteDesktopArg(s string) string {
	if s == "" {
		return `""`
	}
	needsQuote := strings.ContainsAny(s, " \t\n\"'\\$`><~|&;()*?#")
	if !needsQuote {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '"', '\\', '$', '`':
			b.WriteByte('\\')
			b.WriteByte(c)
		default:
			b.WriteByte(c)
		}
	}
	b.WriteByte('"')
	return b.String()
}
