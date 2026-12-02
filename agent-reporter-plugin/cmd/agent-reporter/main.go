package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"modelreporter/agent-reporter/internal/authcli"
	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/installer"
	"modelreporter/agent-reporter/internal/model"
	"modelreporter/agent-reporter/internal/parser"
	"modelreporter/agent-reporter/internal/queue"
	"modelreporter/agent-reporter/internal/state"
	syncer "modelreporter/agent-reporter/internal/sync"
	"modelreporter/agent-reporter/internal/updater"
	"modelreporter/agent-reporter/internal/uploader"
)

// Version is overridden at build time via -ldflags "-X main.Version=...".
var Version = "0.1.0"

const maxHookStdinBytes = 16 << 20

type appDeps struct {
	spawnFlush  func(binaryPath string) error
	openBrowser func(string) error
	now         func() time.Time
	homeDir     string // optional MODEL_REPORTER_HOME override for tests
	userHome    string // optional user home override for installer/sync tests
}

func main() {
	deps := appDeps{
		spawnFlush: queue.SpawnFlush,
		now:        func() time.Time { return time.Now().UTC() },
	}
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr, deps))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer, deps appDeps) int {
	if len(args) == 0 {
		printUsage(stderr)
		return 1
	}

	switch args[0] {
	case "hook":
		return runHook(args[1:], stdin, stdout, stderr, deps)
	case "flush":
		return runFlush(args[1:], stdout, stderr, deps)
	case "login":
		return runLogin(args[1:], stdout, stderr, deps)
	case "sync":
		return runSync(args[1:], stdout, stderr, deps)
	case "init":
		return runInit(args[1:], stdout, stderr, deps)
	case "install":
		return runInstall(args[1:], stdout, stderr, deps)
	case "uninstall":
		return runUninstall(args[1:], stdout, stderr, deps)
	case "doctor":
		return runDoctor(args[1:], stdout, stderr, deps)
	case "update":
		return runUpdate(args[1:], stdout, stderr, deps)
	case "version", "--version", "-v":
		fmt.Fprintf(stdout, "agent-reporter %s\n", Version)
		return 0
	case "help", "--help", "-h":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown command: %s\n", args[0])
		printUsage(stderr)
		return 1
	}
}

func runHook(args []string, stdin io.Reader, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("hook", flag.ContinueOnError)
	fs.SetOutput(stderr)
	agentFlag := fs.String("agent", "", "agent type (claude-code|codex|antigravity|workbuddy|cursor)")
	eventFlag := fs.String("event", "", "hook event name")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(stdout, "{}")
		return 0
	}

	agent := model.AgentType(strings.TrimSpace(*agentFlag))
	rawEvent := strings.TrimSpace(*eventFlag)
	fallbackStdout := parser.StdoutFor(agent, rawEvent)

	stdinBytes, err := io.ReadAll(io.LimitReader(stdin, maxHookStdinBytes))
	if err != nil {
		fmt.Fprintln(stdout, fallbackStdout)
		return 0
	}

	cfg, _ := config.LoadFrom(deps.homeDir)
	stStore, _ := state.NewStore(deps.homeDir)

	res, parseErr := parser.Parse(parser.Options{
		Agent:      agent,
		RawEvent:   rawEvent,
		Stdin:      stdinBytes,
		Config:     cfg,
		StateStore: stStore,
		Now:        deps.now,
		UserHome:   deps.userHome,
	})

	outJSON := res.StdoutJSON
	if outJSON == "" {
		outJSON = fallbackStdout
	}

	if parseErr == nil && res.Emit && res.Event != nil {
		if cfg.Org != "" {
			res.Event.OrgSlug = cfg.Org
			res.Event.Employee.Org = cfg.Org
		}
		if q, qErr := queue.New(deps.homeDir); qErr == nil {
			if _, enqErr := q.Enqueue(*res.Event); enqErr == nil {
				if deps.spawnFlush != nil {
					_ = deps.spawnFlush("")
				}
			}
		}
	}

	fmt.Fprintln(stdout, outJSON)
	return 0
}

func runFlush(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("flush", flag.ContinueOnError)
	fs.SetOutput(stderr)
	_ = fs.Bool("once", true, "flush queued events once and exit")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	cfg, err := config.LoadFrom(deps.homeDir)
	if err != nil {
		fmt.Fprintf(stderr, "load config failed: %v\n", err)
		return 1
	}
	q, err := queue.New(deps.homeDir)
	if err != nil {
		fmt.Fprintf(stderr, "open queue failed: %v\n", err)
		return 1
	}

	client := uploader.NewClient(cfg)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	res, err := uploader.FlushQueue(ctx, q, client)
	if err != nil {
		if errors.Is(err, uploader.ErrNoServerURL) {
			fmt.Fprintf(stderr, "flush skipped: %v (run 'agent-reporter init --server <url>' first)\n", err)
			return 1
		}
		fmt.Fprintf(stderr, "flush error (sent=%d, remaining=%d): %v\n", res.Sent, res.Remaining, err)
		return 1
	}

	if res.LockedByOther {
		fmt.Fprintln(stdout, "flush already in progress")
		return 0
	}
	fmt.Fprintf(stdout, "flushed %d event(s), %d remaining\n", res.Sent, res.Remaining)
	return 0
}

func runInit(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	fs.SetOutput(stderr)
	serverURL := fs.String("server", "", "ModelReporter server URL (default: "+config.DefaultServerURL+")")
	token := fs.String("token", "", "API token for Bearer authentication")
	org := fs.String("org", "", "organization slug (e.g. geekcloud)")
	empID := fs.String("employee-id", "", "employee ID")
	empName := fs.String("employee-name", "", "employee display name")
	email := fs.String("email", "", "employee email")
	dept := fs.String("department", "", "employee department")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	cfg, _ := config.LoadFrom(deps.homeDir)
	if v := strings.TrimSpace(*serverURL); v != "" {
		cfg.ServerURL = strings.TrimRight(v, "/")
	}
	if cfg.ServerURL == "" {
		cfg.ServerURL = config.DefaultServerURL
	}
	if v := strings.TrimSpace(*token); v != "" {
		cfg.APIKey = v
	}
	if v := strings.TrimSpace(*org); v != "" {
		cfg.Org = v
	}
	if v := strings.TrimSpace(*empID); v != "" {
		cfg.Employee.ID = v
	}
	if v := strings.TrimSpace(*empName); v != "" {
		cfg.Employee.Name = v
	}
	if v := strings.TrimSpace(*email); v != "" {
		cfg.Employee.Email = v
	}
	if v := strings.TrimSpace(*dept); v != "" {
		cfg.Employee.Department = v
	}

	if cfg.ServerURL == "" {
		fmt.Fprintln(stderr, "error: --server is required")
		return 1
	}

	if err := config.Save(deps.homeDir, cfg); err != nil {
		fmt.Fprintf(stderr, "save config failed: %v\n", err)
		return 1
	}
	path, _ := config.ConfigPath(deps.homeDir)
	if cfg.Org != "" {
		fmt.Fprintf(stdout, "initialized config at %s (server=%s, org=%s)\n", path, cfg.ServerURL, cfg.Org)
	} else {
		fmt.Fprintf(stdout, "initialized config at %s (server=%s)\n", path, cfg.ServerURL)
	}
	return 0
}

func runLogin(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(stderr)
	serverFlag := fs.String("server", "", "ModelReporter server URL (default: "+config.DefaultServerURL+")")
	noBrowser := fs.Bool("no-browser", false, "do not automatically open browser")
	noSync := fs.Bool("no-sync", false, "skip automatic initial sync of recent sessions")
	daysFlag := fs.Int("days", syncer.DefaultDays, "lookback days for initial historical session sync")
	doInstall := fs.Bool("install", false, "automatically install hooks into detected agents after login")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	existing, _ := config.LoadFrom(deps.homeDir)
	targetServer := strings.TrimSpace(*serverFlag)
	if targetServer == "" {
		targetServer = existing.ServerURL
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()

	res, err := authcli.Login(ctx, authcli.Options{
		ServerURL:   targetServer,
		ExistingCfg: existing,
		NoBrowser:   *noBrowser,
		OpenBrowser: deps.openBrowser,
		Out:         stdout,
	})
	if err != nil {
		fmt.Fprintf(stderr, "login failed: %v\n", err)
		return 1
	}

	cfg := res.Config
	if err := config.Save(deps.homeDir, cfg); err != nil {
		fmt.Fprintf(stderr, "save config failed: %v\n", err)
		return 1
	}

	cfgPath, _ := config.ConfigPath(deps.homeDir)
	fmt.Fprintf(stdout, "Login successful! Saved config to %s\n", cfgPath)
	fmt.Fprintf(stdout, "  Server     : %s\n", cfg.ServerURL)
	if cfg.Org != "" {
		fmt.Fprintf(stdout, "  Org        : %s (%s)\n", cfg.Org, res.EnterpriseName)
	}
	fmt.Fprintf(stdout, "  Employee   : %s (%s)\n", cfg.Employee.Name, cfg.Employee.ID)
	fmt.Fprintf(stdout, "  API Key    : %s...\n", maskPrefix(cfg.APIKey, 12))

	if *doInstall {
		userHome, hErr := resolveUserHome(deps)
		binPath, bErr := os.Executable()
		if hErr == nil && bErr == nil {
			if results, iErr := installer.Install(installer.Options{
				BinaryPath: binPath,
				HomeDir:    userHome,
				Targets:    installer.AllTargets(),
			}); iErr == nil {
				for _, r := range results {
					fmt.Fprintf(stdout, "[%s] %s (%s) %s\n", r.Status, r.Target, r.ConfigPath, r.Message)
				}
			}
		}
	}

	if !*noSync && cfg.InitialSyncAt == "" {
		if err := performSyncAndMark(&cfg, *daysFlag, nil, false, stdout, stderr, deps); err != nil {
			fmt.Fprintf(stderr, "warning: initial history sync encountered an issue: %v\n", err)
		}
	}

	if !*doInstall {
		if userHome, hErr := resolveUserHome(deps); hErr == nil {
			if items, dErr := installer.Doctor(installer.Options{HomeDir: userHome, Targets: installer.AllTargets()}); dErr == nil {
				anyInstalled := false
				for _, item := range items {
					if item.Installed {
						anyInstalled = true
						break
					}
				}
				if !anyInstalled {
					fmt.Fprintln(stdout, "Tip: run 'agent-reporter install --targets all' to enable real-time hook reporting.")
				}
			}
		}
	}

	return 0
}

func runSync(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("sync", flag.ContinueOnError)
	fs.SetOutput(stderr)
	daysFlag := fs.Int("days", syncer.DefaultDays, "lookback days of local session transcripts to sync")
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	dryRun := fs.Bool("dry-run", false, "scan and report counts without queueing or uploading")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, "invalid targets: %v\n", err)
		return 1
	}

	cfg, err := config.LoadFrom(deps.homeDir)
	if err != nil {
		fmt.Fprintf(stderr, "load config failed: %v\n", err)
		return 1
	}

	if err := performSyncAndMark(&cfg, *daysFlag, targets, *dryRun, stdout, stderr, deps); err != nil {
		fmt.Fprintf(stderr, "sync failed: %v\n", err)
		return 1
	}
	return 0
}

func performSyncAndMark(
	cfg *config.Config,
	days int,
	targets []installer.Target,
	dryRun bool,
	stdout io.Writer,
	stderr io.Writer,
	deps appDeps,
) error {
	userHome, err := resolveUserHome(deps)
	if err != nil {
		return err
	}
	summary, err := syncer.Run(syncer.Options{
		HomeDir:  deps.homeDir,
		UserHome: userHome,
		Config:   *cfg,
		Days:     days,
		Targets:  targets,
		DryRun:   dryRun,
		Now:      deps.now,
	})
	if err != nil {
		return err
	}

	if dryRun {
		fmt.Fprintf(stdout, "[dry-run] scanned %d session(s), found %d turn(s) in last %d day(s)\n",
			summary.SessionsScanned, summary.TurnsParsed, summary.Days)
		return nil
	}

	var sentCount, remCount int
	if summary.EventsQueued > 0 && strings.TrimSpace(cfg.ServerURL) != "" {
		q, qErr := queue.New(deps.homeDir)
		if qErr == nil {
			client := uploader.NewClient(*cfg)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			res, fErr := uploader.FlushQueue(ctx, q, client)
			cancel()
			sentCount = res.Sent
			remCount = res.Remaining
			if fErr != nil {
				fmt.Fprintf(stderr, "sync flush warning (sent=%d, remaining=%d): %v\n", sentCount, remCount, fErr)
			}
		}
	}

	nowFn := deps.now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	cfg.InitialSyncAt = nowFn().UTC().Format(time.RFC3339)
	_ = config.Save(deps.homeDir, *cfg)

	fmt.Fprintf(stdout, "synced %d session(s), %d turn(s) in last %d day(s) (uploaded=%d, queued=%d)\n",
		summary.SessionsScanned, summary.TurnsParsed, summary.Days, sentCount, remCount)
	return nil
}

func maskPrefix(s string, keep int) string {
	s = strings.TrimSpace(s)
	if len(s) <= keep {
		return s
	}
	return s[:keep]
}

func runInstall(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	binaryFlag := fs.String("binary", "", "path to agent-reporter binary")
	dryRun := fs.Bool("dry-run", false, "preview changes without writing files")
	noSync := fs.Bool("no-sync", false, "skip automatic initial sync of recent sessions")
	daysFlag := fs.Int("days", syncer.DefaultDays, "lookback days for automatic initial sync")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, "invalid targets: %v\n", err)
		return 1
	}
	binPath := strings.TrimSpace(*binaryFlag)
	if binPath == "" {
		binPath, err = os.Executable()
		if err != nil {
			fmt.Fprintf(stderr, "resolve executable path failed: %v\n", err)
			return 1
		}
	}

	homeDir, err := resolveUserHome(deps)
	if err != nil {
		fmt.Fprintf(stderr, "resolve home dir failed: %v\n", err)
		return 1
	}

	results, err := installer.Install(installer.Options{
		BinaryPath: binPath,
		HomeDir:    homeDir,
		Targets:    targets,
		DryRun:     *dryRun,
	})
	if err != nil {
		fmt.Fprintf(stderr, "install failed: %v\n", err)
		return 1
	}
	for _, r := range results {
		fmt.Fprintf(stdout, "[%s] %s (%s) %s\n", r.Status, r.Target, r.ConfigPath, r.Message)
	}
	if !*dryRun && !*noSync {
		cfg, cfgErr := config.LoadFrom(deps.homeDir)
		if cfgErr == nil && cfg.APIKey != "" && cfg.InitialSyncAt == "" {
			if err := performSyncAndMark(&cfg, *daysFlag, targets, false, stdout, stderr, deps); err != nil {
				fmt.Fprintf(stderr, "warning: initial history sync encountered an issue: %v\n", err)
			}
		}
	}
	return 0
}

func runUninstall(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	dryRun := fs.Bool("dry-run", false, "preview changes without writing files")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, "invalid targets: %v\n", err)
		return 1
	}
	homeDir, err := resolveUserHome(deps)
	if err != nil {
		fmt.Fprintf(stderr, "resolve home dir failed: %v\n", err)
		return 1
	}

	results, err := installer.Uninstall(installer.Options{
		HomeDir: homeDir,
		Targets: targets,
		DryRun:  *dryRun,
	})
	if err != nil {
		fmt.Fprintf(stderr, "uninstall failed: %v\n", err)
		return 1
	}
	for _, r := range results {
		fmt.Fprintf(stdout, "[%s] %s (%s) %s\n", r.Status, r.Target, r.ConfigPath, r.Message)
	}
	return 0
}

func runDoctor(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, "invalid targets: %v\n", err)
		return 1
	}
	homeDir, err := resolveUserHome(deps)
	if err != nil {
		fmt.Fprintf(stderr, "resolve home dir failed: %v\n", err)
		return 1
	}

	cfg, cfgErr := config.LoadFrom(deps.homeDir)
	cfgPath, _ := config.ConfigPath(deps.homeDir)
	if cfgErr != nil {
		fmt.Fprintf(stdout, "config: ERROR (%s: %v)\n", cfgPath, cfgErr)
	} else if cfg.ServerURL == "" {
		fmt.Fprintf(stdout, "config: NOT CONFIGURED (%s)\n", cfgPath)
	} else if cfg.Org != "" {
		fmt.Fprintf(stdout, "config: OK (%s, server=%s, org=%s, employee=%s)\n", cfgPath, cfg.ServerURL, cfg.Org, cfg.Employee.ID)
	} else {
		fmt.Fprintf(stdout, "config: OK (%s, server=%s, employee=%s)\n", cfgPath, cfg.ServerURL, cfg.Employee.ID)
	}

	if q, qErr := queue.New(deps.homeDir); qErr == nil {
		cnt, _ := q.Count()
		fmt.Fprintf(stdout, "queue: %d pending event(s) (%s)\n", cnt, q.Dir())
	}

	items, err := installer.Doctor(installer.Options{
		HomeDir: homeDir,
		Targets: targets,
	})
	if err != nil {
		fmt.Fprintf(stderr, "doctor failed: %v\n", err)
		return 1
	}
	for _, item := range items {
		mark := "MISSING"
		if item.Installed {
			mark = "OK"
		}
		fmt.Fprintf(stdout, "hook[%s]: %s (%s) %s\n", item.Target, mark, item.ConfigPath, item.Detail)
	}
	return 0
}

func runUpdate(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	fs.SetOutput(stderr)
	serverFlag := fs.String("server", "", "ModelReporter server URL (default: configured server or "+config.DefaultServerURL+")")
	checkOnly := fs.Bool("check", false, "check whether an update is available without downloading")
	force := fs.Bool("force", false, "download and replace binary even if sha256 matches")
	binaryFlag := fs.String("binary", "", "target binary path to update (default: current executable)")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targetServer := strings.TrimSpace(*serverFlag)
	if targetServer == "" {
		if cfg, err := config.LoadFrom(deps.homeDir); err == nil && strings.TrimSpace(cfg.ServerURL) != "" {
			targetServer = cfg.ServerURL
		} else {
			targetServer = config.DefaultServerURL
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	res, err := updater.Run(ctx, updater.Options{
		ServerURL:      targetServer,
		TargetPath:     strings.TrimSpace(*binaryFlag),
		CurrentVersion: Version,
		CheckOnly:      *checkOnly,
		Force:          *force,
	})
	if err != nil {
		fmt.Fprintf(stderr, "update failed: %v\n", err)
		return 1
	}

	if res.UpToDate {
		fmt.Fprintf(stdout, "already up to date (%s, sha256=%s)\n", res.TargetPath, shortHash(res.CurrentSHA256))
		return 0
	}
	if *checkOnly {
		fmt.Fprintf(stdout, "update available for %s (%s): local=%s remote=%s\n",
			res.Platform, res.TargetPath, shortHash(res.CurrentSHA256), shortHash(res.RemoteSHA256))
		return 0
	}

	fmt.Fprintf(stdout, "updated %s (%s, %d bytes, sha256=%s)\n",
		res.TargetPath, res.Platform, res.BytesWritten, shortHash(res.RemoteSHA256))
	return 0
}

func shortHash(h string) string {
	h = strings.TrimSpace(h)
	if len(h) > 12 {
		return h[:12]
	}
	if h == "" {
		return "none"
	}
	return h
}

func resolveUserHome(deps appDeps) (string, error) {
	if deps.userHome != "" {
		return deps.userHome, nil
	}
	return os.UserHomeDir()
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, `Usage: agent-reporter <command> [options]

Commands:
  login      [--server <url>] [--no-browser] [--no-sync] [--days 30] [--install]
  sync       [--days 30] [--targets all|...] [--dry-run]
  install    [--targets all|claude-code,codex,...] [--binary <path>] [--dry-run] [--no-sync]
  uninstall  [--targets all|...] [--dry-run]
  doctor     [--targets all|...]
  update     [--server <url>] [--check] [--force] [--binary <path>]
  init       --server <url> [--token <t>] [--org <slug>] [--employee-id <id>] [--employee-name <name>] [--email <e>] [--department <d>]
  hook       --agent <claude-code|codex|antigravity|workbuddy|cursor> [--event <name>]
  flush      [--once]
  version`)
}
