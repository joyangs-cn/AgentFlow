package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/gui"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/queue"
)

// Version is overridden at build time via -ldflags "-X main.Version=...".
var Version = "0.3.0"

func main() {
	rawCfg, _ := config.LoadFileFrom("")
	restoreBase := i18n.WithLang(rawCfg.Language)
	defer restoreBase()

	langFlag, hasLangFlag, cleanArgs, langErr := i18n.ExtractCLILangFlag(os.Args[1:])
	if langErr != nil {
		fmt.Fprintf(os.Stderr, "%s: %v\n", i18n.Pick("参数错误", "error"), langErr)
		os.Exit(1)
	}
	langOverride := ""
	if hasLangFlag {
		if langFlag == "" {
			langOverride = "auto"
		} else {
			langOverride = langFlag
		}
		restoreFlag := i18n.WithLang(langFlag)
		defer restoreFlag()
	}

	if len(cleanArgs) > 0 && cleanArgs[0] == "gui" {
		cleanArgs = cleanArgs[1:]
	}

	if len(cleanArgs) > 0 {
		deps := gui.CLIDeps{
			SpawnFlush:    queue.SpawnFlush,
			NotifyConsent: gui.NotifyHookConsent,
			Now:           func() time.Time { return time.Now().UTC() },
		}
		switch cleanArgs[0] {
		case "hook":
			os.Exit(gui.ExecuteHookCommand(cleanArgs[1:], os.Stdin, os.Stdout, os.Stderr, deps))
		case "flush":
			os.Exit(gui.ExecuteFlushCommand(cleanArgs[1:], os.Stdout, os.Stderr, deps))
		case "prompt-session":
			os.Exit(gui.ExecutePromptSessionCommand(cleanArgs[1:], os.Stderr, deps))
		case "install":
			os.Exit(gui.ExecuteInstallCommand(cleanArgs[1:], os.Stdout, os.Stderr, deps))
		case "uninstall":
			os.Exit(gui.ExecuteUninstallCommand(cleanArgs[1:], os.Stdout, os.Stderr, deps))
		case "doctor":
			os.Exit(gui.ExecuteDoctorCommand(cleanArgs[1:], os.Stdout, os.Stderr, deps))
		case "mcp":
			os.Exit(gui.ExecuteMCPCommand(cleanArgs[1:], os.Stdout, os.Stderr, deps))
		case "version", "--version", "-v":
			fmt.Printf("agent-flow-gui %s\n", Version)
			return
		case "help", "--help", "-h":
			fmt.Println(i18n.Pick(
				`用法: agent-flow-gui [命令] [选项]

全局选项:
  --lang auto|zh-CN|en   设置命令行与界面语言（默认自动检测系统环境）

命令:
  gui            [--port 0] [--headless] [--silent] [--open] [--tab relay|sessions|memory|overview|assistant|settings]
  prompt-session --session-key <agent:session_id>
  install        [--targets all|claude-code,codex,...] [--binary <path>] [--dry-run] [--no-sync]
  uninstall      [--targets all|...] [--dry-run]
  doctor         [--targets all|...]
  mcp            [status|install|uninstall] [--targets all|...] [--dry-run] [--force]
  hook           --agent <claude-code|codex|antigravity|workbuddy|cursor> [--event <name>]
  flush          [--once]
  version`,
				`Usage: agent-flow-gui [command] [options]

Global options:
  --lang auto|zh-CN|en   Set UI/CLI language (default: auto-detect OS/env)

Commands:
  gui            [--port 0] [--headless] [--silent] [--open] [--tab relay|sessions|memory|overview|assistant|settings]
  prompt-session --session-key <agent:session_id>
  install        [--targets all|claude-code,codex,...] [--binary <path>] [--dry-run] [--no-sync]
  uninstall      [--targets all|...] [--dry-run]
  doctor         [--targets all|...]
  mcp            [status|install|uninstall] [--targets all|...] [--dry-run] [--force]
  hook           --agent <claude-code|codex|antigravity|workbuddy|cursor> [--event <name>]
  flush          [--once]
  version`,
			))
			return
		}
	}

	fs := flag.NewFlagSet("agent-flow-gui", flag.ExitOnError)
	port := fs.Int("port", 0, "loopback HTTP port (default: ephemeral)")
	headless := fs.Bool("headless", false, "run HTTP/SSE server without native tray UI")
	silent := fs.Bool("silent", false, "start minimized in system tray without opening the Control Center window")
	openFlag := fs.Bool("open", false, "open Control Center window on startup")
	openURL := fs.String("open-url", "", "handle agentflow:// deep link URL")
	tab := fs.String("tab", "", "initial tab when opening Control Center")
	showVersion := fs.Bool("version", false, "print version and exit")
	_ = fs.Parse(cleanArgs)

	if *showVersion {
		fmt.Printf("agent-flow-gui %s\n", Version)
		return
	}

	deepLink := strings.TrimSpace(*openURL)
	if deepLink == "" {
		for _, arg := range fs.Args() {
			if strings.HasPrefix(strings.ToLower(strings.TrimSpace(arg)), "agentflow://") {
				deepLink = strings.TrimSpace(arg)
				break
			}
		}
	}
	if deepLink != "" && gui.ForwardDeepLink("", deepLink) {
		return
	}

	shouldOpen := *openFlag || deepLink != "" || (!*silent && !*headless)
	if err := gui.RunDesktop(context.Background(), gui.RunDesktopOptions{
		Port:            *port,
		Headless:        *headless,
		Silent:          *silent,
		Open:            shouldOpen,
		Tab:             *tab,
		Version:         Version,
		InitialDeepLink: deepLink,
		Language:        langOverride,
	}); err != nil {
		fmt.Fprintf(os.Stderr, i18n.Pick("agent-flow-gui 错误: %v\n", "agent-flow-gui error: %v\n"), err)
		os.Exit(1)
	}
}
