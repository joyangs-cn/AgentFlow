package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"time"

	"modelreporter/agent-reporter/internal/gui"
	"modelreporter/agent-reporter/internal/queue"
)

// Version is overridden at build time via -ldflags "-X main.Version=...".
var Version = "0.2.10"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "gui" {
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}

	if len(os.Args) > 1 {
		deps := gui.CLIDeps{
			SpawnFlush:    queue.SpawnFlush,
			NotifyConsent: gui.NotifyHookConsent,
			Now:           func() time.Time { return time.Now().UTC() },
		}
		switch os.Args[1] {
		case "hook":
			os.Exit(gui.ExecuteHookCommand(os.Args[2:], os.Stdin, os.Stdout, os.Stderr, deps))
		case "flush":
			os.Exit(gui.ExecuteFlushCommand(os.Args[2:], os.Stdout, os.Stderr, deps))
		case "prompt-session":
			os.Exit(gui.ExecutePromptSessionCommand(os.Args[2:], os.Stderr, deps))
		case "install":
			os.Exit(gui.ExecuteInstallCommand(os.Args[2:], os.Stdout, os.Stderr, deps))
		case "uninstall":
			os.Exit(gui.ExecuteUninstallCommand(os.Args[2:], os.Stdout, os.Stderr, deps))
		case "doctor":
			os.Exit(gui.ExecuteDoctorCommand(os.Args[2:], os.Stdout, os.Stderr, deps))
		case "version", "--version", "-v":
			fmt.Printf("agent-reporter-gui %s\n", Version)
			return
		case "help", "--help", "-h":
			fmt.Println(`Usage: agent-reporter-gui [command] [options]

Commands:
  gui            [--port 0] [--headless] [--silent] [--open] [--tab overview|sync|remote|privacy|settings]
  prompt-session --session-key <agent:session_id>
  install        [--targets all|claude-code,codex,...] [--binary <path>] [--dry-run] [--no-sync]
  uninstall      [--targets all|...] [--dry-run]
  doctor         [--targets all|...]
  hook           --agent <claude-code|codex|antigravity|workbuddy|cursor> [--event <name>]
  flush          [--once]
  version`)
			return
		}
	}

	fs := flag.NewFlagSet("agent-reporter-gui", flag.ExitOnError)
	port := fs.Int("port", 0, "loopback HTTP port (default: ephemeral)")
	headless := fs.Bool("headless", false, "run HTTP/SSE server without native tray UI")
	silent := fs.Bool("silent", false, "start minimized in system tray without opening the Control Center window")
	openFlag := fs.Bool("open", false, "open Control Center window on startup")
	tab := fs.String("tab", "", "initial tab when opening Control Center")
	showVersion := fs.Bool("version", false, "print version and exit")
	_ = fs.Parse(os.Args[1:])

	if *showVersion {
		fmt.Printf("agent-reporter-gui %s\n", Version)
		return
	}

	shouldOpen := *openFlag || (!*silent && !*headless)
	if err := gui.RunDesktop(context.Background(), gui.RunDesktopOptions{
		Port:     *port,
		Headless: *headless,
		Silent:   *silent,
		Open:     shouldOpen,
		Tab:      *tab,
	}); err != nil {
		fmt.Fprintf(os.Stderr, "agent-reporter-gui error: %v\n", err)
		os.Exit(1)
	}
}
