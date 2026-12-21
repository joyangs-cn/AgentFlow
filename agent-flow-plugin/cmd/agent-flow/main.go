package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/authcli"
	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/gui"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/installer"
	"modelreporter/agent-flow/internal/queue"
	syncer "modelreporter/agent-flow/internal/sync"
	"modelreporter/agent-flow/internal/updater"
	"modelreporter/agent-flow/internal/uploader"
)

// Version is overridden at build time via -ldflags "-X main.Version=...".
var Version = "0.3.0"

type appDeps struct {
	spawnFlush    func(binaryPath string) error
	openBrowser   func(string) error
	notifyConsent func(homeDir, sessionKey, title, projectPath string) error
	now           func() time.Time
	homeDir       string // optional MODEL_REPORTER_HOME override for tests
	userHome      string // optional user home override for installer/sync tests
	langOverride  string // optional explicit --lang value passed on CLI
}

func main() {
	deps := appDeps{
		spawnFlush:    queue.SpawnFlush,
		notifyConsent: gui.NotifyHookConsent,
		now:           func() time.Time { return time.Now().UTC() },
	}
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr, deps))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer, deps appDeps) int {
	// Resolve base config language first so ExtractCLILangFlag error messages use configured language.
	rawCfg, _ := config.LoadFileFrom(deps.homeDir)
	restoreBase := i18n.WithLang(rawCfg.Language)
	defer restoreBase()

	langFlag, hasLangFlag, cleanArgs, langErr := i18n.ExtractCLILangFlag(args)
	if langErr != nil {
		fmt.Fprintf(stderr, "%s: %v\n", i18n.Pick("参数错误", "error"), langErr)
		return 1
	}
	if hasLangFlag {
		if langFlag == "" {
			deps.langOverride = "auto"
		} else {
			deps.langOverride = langFlag
		}
		restoreFlag := i18n.WithLang(langFlag)
		defer restoreFlag()
	}
	args = cleanArgs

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
	case "gui":
		return runGUI(args[1:], stdout, stderr, deps)
	case "prompt-session":
		return runPromptSession(args[1:], stdout, stderr, deps)
	case "init":
		return runInit(args[1:], stdout, stderr, deps)
	case "install":
		return runInstall(args[1:], stdout, stderr, deps)
	case "uninstall":
		return runUninstall(args[1:], stdout, stderr, deps)
	case "doctor":
		return runDoctor(args[1:], stdout, stderr, deps)
	case "mcp":
		return runMCP(args[1:], stdout, stderr, deps)
	case "update":
		return runUpdate(args[1:], stdout, stderr, deps)
	case "version", "--version", "-v":
		fmt.Fprintf(stdout, "agent-flow %s\n", Version)
		return 0
	case "help", "--help", "-h":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, i18n.Pick("未知命令: %s\n", "unknown command: %s\n"), args[0])
		printUsage(stderr)
		return 1
	}
}

func (d appDeps) toCLIDeps() gui.CLIDeps {
	return gui.CLIDeps{
		HomeDir:       d.homeDir,
		UserHome:      d.userHome,
		SpawnFlush:    d.spawnFlush,
		NotifyConsent: d.notifyConsent,
		Now:           d.now,
	}
}

func runHook(args []string, stdin io.Reader, stdout, stderr io.Writer, deps appDeps) int {
	return gui.ExecuteHookCommand(args, stdin, stdout, stderr, deps.toCLIDeps())
}

func runFlush(args []string, stdout, stderr io.Writer, deps appDeps) int {
	return gui.ExecuteFlushCommand(args, stdout, stderr, deps.toCLIDeps())
}

func runInit(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	fs.SetOutput(stderr)
	serverURL := fs.String("server", "", "AgentFlow server URL (default: "+config.DefaultServerURL+")")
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
	rawCfg, _ := config.LoadFileFrom(deps.homeDir)
	cfg.Language = rawCfg.Language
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
		fmt.Fprintln(stderr, i18n.Pick("错误: 必须提供 --server", "error: --server is required"))
		return 1
	}

	if err := config.Save(deps.homeDir, cfg); err != nil {
		fmt.Fprintf(stderr, i18n.Pick("保存配置失败: %v\n", "save config failed: %v\n"), err)
		return 1
	}
	path, _ := config.ConfigPath(deps.homeDir)
	if cfg.Org != "" {
		fmt.Fprintf(stdout, i18n.Pick("已在 %s 初始化配置 (server=%s, org=%s)\n", "initialized config at %s (server=%s, org=%s)\n"), path, cfg.ServerURL, cfg.Org)
	} else {
		fmt.Fprintf(stdout, i18n.Pick("已在 %s 初始化配置 (server=%s)\n", "initialized config at %s (server=%s)\n"), path, cfg.ServerURL)
	}
	return 0
}

func runLogin(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(stderr)
	serverFlag := fs.String("server", "", "AgentFlow server URL (default: "+config.DefaultServerURL+")")
	noBrowser := fs.Bool("no-browser", false, "do not automatically open browser")
	noSync := fs.Bool("no-sync", false, "skip automatic initial sync of recent sessions")
	daysFlag := fs.Int("days", syncer.DefaultDays, "lookback days for initial historical session sync")
	doInstall := fs.Bool("install", false, "automatically install hooks into detected agents after login")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	existing, _ := config.LoadFrom(deps.homeDir)
	rawCfg, _ := config.LoadFileFrom(deps.homeDir)
	existing.Language = rawCfg.Language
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
		fmt.Fprintf(stderr, i18n.Pick("登录失败: %v\n", "login failed: %v\n"), err)
		return 1
	}

	cfg := res.Config
	if err := config.Save(deps.homeDir, cfg); err != nil {
		fmt.Fprintf(stderr, i18n.Pick("保存配置失败: %v\n", "save config failed: %v\n"), err)
		return 1
	}

	cfgPath, _ := config.ConfigPath(deps.homeDir)
	fmt.Fprintf(stdout, "%s %s\n", i18n.Pick("登录成功！配置已保存至", "Login successful! Saved config to"), cfgPath)
	fmt.Fprintf(stdout, "  %-11s: %s\n", i18n.Pick("服务端地址", "Server"), cfg.ServerURL)
	if cfg.Org != "" {
		fmt.Fprintf(stdout, "  %-11s: %s (%s)\n", i18n.Pick("组织", "Org"), cfg.Org, res.EnterpriseName)
	}
	fmt.Fprintf(stdout, "  %-11s: %s (%s)\n", i18n.Pick("员工", "Employee"), cfg.Employee.Name, cfg.Employee.ID)
	fmt.Fprintf(stdout, "  %-11s: %s...\n", "API Key", maskPrefix(cfg.APIKey, 12))

	if *doInstall {
		userHome, hErr := resolveUserHome(deps)
		binPath, bErr := os.Executable()
		if hErr == nil && bErr == nil {
			if !isGoTestBinary(binPath) {
				if stable, sErr := installer.EnsureStableBinary(userHome, deps.homeDir, binPath); sErr == nil && stable != "" {
					binPath = stable
				}
			}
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
			fmt.Fprintf(stderr, i18n.Pick("警告: 初始历史同步出现问题: %v\n", "warning: initial history sync encountered an issue: %v\n"), err)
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
					fmt.Fprintln(stdout, i18n.Pick("提示: 可运行 'agent-flow install --targets all' 开启实时 hooks 上报。", "Tip: run 'agent-flow install --targets all' to enable real-time hook reporting."))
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
	sinceFlag := fs.String("since", "", "inclusive start date (YYYY-MM-DD)")
	untilFlag := fs.String("until", "", "inclusive end date (YYYY-MM-DD)")
	targetsFlag := fs.String("targets", "all", "comma-separated targets or 'all'")
	dryRun := fs.Bool("dry-run", false, "scan and report counts without queueing or uploading")
	listOnly := fs.Bool("list", false, "list matching local sessions without uploading")
	jsonOut := fs.Bool("json", false, "output JSON")
	sessionsFlag := fs.String("sessions", "", "comma-separated session keys (<agent>:<session_id>) to sync selectively")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targets, err := installer.ParseTargets(*targetsFlag)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("无效的工具目标: %v\n", "invalid targets: %v\n"), err)
		return 1
	}

	cfg, err := config.LoadFrom(deps.homeDir)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("加载配置失败: %v\n", "load config failed: %v\n"), err)
		return 1
	}

	userHome, err := resolveUserHome(deps)
	if err != nil {
		fmt.Fprintf(stderr, i18n.Pick("解析用户主目录失败: %v\n", "resolve home dir failed: %v\n"), err)
		return 1
	}

	scanOpts := syncer.ScanOptions{
		HomeDir:   deps.homeDir,
		UserHome:  userHome,
		Config:    cfg,
		Days:      *daysFlag,
		StartDate: strings.TrimSpace(*sinceFlag),
		EndDate:   strings.TrimSpace(*untilFlag),
		Targets:   targets,
		Now:       deps.now,
	}

	if *listOnly {
		res, err := syncer.ScanLocalSessions(scanOpts)
		if err != nil {
			fmt.Fprintf(stderr, i18n.Pick("扫描失败: %v\n", "scan failed: %v\n"), err)
			return 1
		}
		if *jsonOut {
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			_ = enc.Encode(res)
			return 0
		}
		fmt.Fprintf(stdout, i18n.Pick("本地会话 (%s ~ %s): %d\n", "local sessions (%s ~ %s): %d\n"), res.StartDate, res.EndDate, res.Total)
		for _, s := range res.Sessions {
			fmt.Fprintf(stdout, "  %-12s %-10s %2d/%-2d %-24s %s\n",
				s.AgentType, s.SyncStatus, s.SyncedTurns, s.TurnCount, s.SessionKey, s.Title)
		}
		return 0
	}

	selectedKeys := splitCSV(*sessionsFlag)
	if len(selectedKeys) > 0 || scanOpts.StartDate != "" || scanOpts.EndDate != "" {
		if len(selectedKeys) == 0 {
			res, err := syncer.ScanLocalSessions(scanOpts)
			if err != nil {
				fmt.Fprintf(stderr, i18n.Pick("扫描失败: %v\n", "scan failed: %v\n"), err)
				return 1
			}
			for _, s := range res.Sessions {
				selectedKeys = append(selectedKeys, s.SessionKey)
			}
		}
		if *dryRun {
			if *jsonOut {
				_ = json.NewEncoder(stdout).Encode(map[string]any{
					"dry_run":      true,
					"session_keys": selectedKeys,
					"count":        len(selectedKeys),
				})
				return 0
			}
			fmt.Fprintf(stdout, i18n.Pick("[演练] 已选中 %d 个会话准备同步\n", "[dry-run] selected %d session(s) for sync\n"), len(selectedKeys))
			return 0
		}

		summary, err := syncer.SyncSelectedSessions(syncer.SyncSelectedOptions{
			ScanOptions: scanOpts,
			SessionKeys: selectedKeys,
		})
		if err != nil {
			fmt.Fprintf(stderr, i18n.Pick("选择性同步失败: %v\n", "selective sync failed: %v\n"), err)
			return 1
		}
		var sentCount, remCount int
		if summary.EventsQueued > 0 && strings.TrimSpace(cfg.ServerURL) != "" {
			if q, qErr := queue.New(deps.homeDir); qErr == nil {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				res, fErr := uploader.FlushQueue(ctx, q, uploader.NewClient(cfg))
				cancel()
				sentCount = res.Sent
				remCount = res.Remaining
				if fErr != nil {
					fmt.Fprintf(stderr, i18n.Pick("同步上报警告 (sent=%d, remaining=%d): %v\n", "sync flush warning (sent=%d, remaining=%d): %v\n"), sentCount, remCount, fErr)
				}
			}
		}
		if *jsonOut {
			_ = json.NewEncoder(stdout).Encode(map[string]any{
				"sessions_synced": summary.SessionsScanned,
				"turns_parsed":    summary.TurnsParsed,
				"events_queued":   summary.EventsQueued,
				"uploaded":        sentCount,
				"remaining":       remCount,
			})
			return 0
		}
		fmt.Fprintf(stdout, i18n.Pick("已同步 %d 个选中会话，共 %d 轮对话 (uploaded=%d, queued=%d)\n", "synced %d selected session(s), %d turn(s) (uploaded=%d, queued=%d)\n"),
			summary.SessionsScanned, summary.TurnsParsed, sentCount, remCount)
		return 0
	}

	if err := performSyncAndMark(&cfg, *daysFlag, targets, *dryRun, stdout, stderr, deps); err != nil {
		fmt.Fprintf(stderr, i18n.Pick("同步失败: %v\n", "sync failed: %v\n"), err)
		return 1
	}
	return 0
}

func splitCSV(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if t := strings.TrimSpace(part); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func runGUI(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("gui", flag.ContinueOnError)
	fs.SetOutput(stderr)
	portFlag := fs.Int("port", 0, "loopback HTTP port (default: ephemeral)")
	headless := fs.Bool("headless", false, "run HTTP/SSE server without native tray UI")
	silentFlag := fs.Bool("silent", false, "start minimized in system tray when already configured")
	openFlag := fs.Bool("open", false, "open Control Center window on startup")
	tabFlag := fs.String("tab", "", "initial tab when opening Control Center")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	userHome, _ := resolveUserHome(deps)
	if err := gui.RunDesktop(context.Background(), gui.RunDesktopOptions{
		HomeDir:     deps.homeDir,
		UserHome:    userHome,
		Port:        *portFlag,
		Headless:    *headless,
		Silent:      *silentFlag,
		Open:        *openFlag,
		Tab:         *tabFlag,
		Version:     Version,
		OpenBrowser: deps.openBrowser,
		Out:         stdout,
		Language:    deps.langOverride,
	}); err != nil {
		fmt.Fprintf(stderr, i18n.Pick("启动桌面 GUI 失败: %v\n", "gui failed: %v\n"), err)
		return 1
	}
	return 0
}

func runPromptSession(args []string, stdout, stderr io.Writer, deps appDeps) int {
	return gui.ExecutePromptSessionCommand(args, stderr, deps.toCLIDeps())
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
		if i18n.IsEnglish() {
			fmt.Fprintf(stdout, "[dry-run] scanned %d session(s), found %d turn(s) in last %d day(s)\n",
				summary.SessionsScanned, summary.TurnsParsed, summary.Days)
		} else {
			fmt.Fprintf(stdout, "[演练] 最近 %d 天共扫描 %d 个会话、%d 轮对话\n",
				summary.Days, summary.SessionsScanned, summary.TurnsParsed)
		}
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
				fmt.Fprintf(stderr, i18n.Pick("同步上报警告 (sent=%d, remaining=%d): %v\n", "sync flush warning (sent=%d, remaining=%d): %v\n"), sentCount, remCount, fErr)
			}
		}
	}

	nowFn := deps.now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	cfg.InitialSyncAt = nowFn().UTC().Format(time.RFC3339)
	_ = config.Save(deps.homeDir, *cfg)

	if i18n.IsEnglish() {
		fmt.Fprintf(stdout, "synced %d session(s), %d turn(s) in last %d day(s) (uploaded=%d, queued=%d)\n",
			summary.SessionsScanned, summary.TurnsParsed, summary.Days, sentCount, remCount)
	} else {
		fmt.Fprintf(stdout, "已同步最近 %d 天 %d 个会话、%d 轮对话 (uploaded=%d, queued=%d)\n",
			summary.Days, summary.SessionsScanned, summary.TurnsParsed, sentCount, remCount)
	}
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
	cliDeps := deps.toCLIDeps()
	cliDeps.PostInstall = func(cfg config.Config, targets []installer.Target, days int) {
		if err := performSyncAndMark(&cfg, days, targets, false, stdout, stderr, deps); err != nil {
			fmt.Fprintf(stderr, i18n.Pick("警告: 初始历史同步出现问题: %v\n", "warning: initial history sync encountered an issue: %v\n"), err)
		}
	}
	return gui.ExecuteInstallCommand(args, stdout, stderr, cliDeps)
}

func runUninstall(args []string, stdout, stderr io.Writer, deps appDeps) int {
	return gui.ExecuteUninstallCommand(args, stdout, stderr, deps.toCLIDeps())
}

func runDoctor(args []string, stdout, stderr io.Writer, deps appDeps) int {
	return gui.ExecuteDoctorCommand(args, stdout, stderr, deps.toCLIDeps())
}

func runMCP(args []string, stdout, stderr io.Writer, deps appDeps) int {
	return gui.ExecuteMCPCommand(args, stdout, stderr, deps.toCLIDeps())
}

func runUpdate(args []string, stdout, stderr io.Writer, deps appDeps) int {
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	fs.SetOutput(stderr)
	serverFlag := fs.String("server", "", "AgentFlow server URL (default: configured server or "+config.DefaultServerURL+")")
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
		fmt.Fprintf(stderr, i18n.Pick("更新失败: %v\n", "update failed: %v\n"), err)
		return 1
	}

	if res.UpToDate {
		fmt.Fprintf(stdout, i18n.Pick("当前已是最新版本 (%s, sha256=%s)\n", "already up to date (%s, sha256=%s)\n"), res.TargetPath, shortHash(res.CurrentSHA256))
		return 0
	}
	if *checkOnly {
		fmt.Fprintf(stdout, i18n.Pick("发现可用更新 %s (%s): local=%s remote=%s\n", "update available for %s (%s): local=%s remote=%s\n"),
			res.Platform, res.TargetPath, shortHash(res.CurrentSHA256), shortHash(res.RemoteSHA256))
		return 0
	}

	fmt.Fprintf(stdout, i18n.Pick("已更新 %s (%s, %d bytes, sha256=%s)\n", "updated %s (%s, %d bytes, sha256=%s)\n"),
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

func isGoTestBinary(path string) bool {
	return strings.HasSuffix(path, ".test") || strings.Contains(filepath.Base(path), ".test")
}

func resolveUserHome(deps appDeps) (string, error) {
	if deps.userHome != "" {
		return deps.userHome, nil
	}
	return os.UserHomeDir()
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, i18n.Pick(
		`用法: agent-flow <命令> [选项]

全局选项:
  --lang auto|zh-CN|en   设置命令行与界面语言（默认自动检测系统环境）

命令:
  login          [--server <url>] [--no-browser] [--no-sync] [--days 30] [--install]
  sync           [--days 30] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--targets all|...] [--list] [--json] [--sessions k1,k2] [--dry-run]
  gui            [--port 0] [--headless] [--silent] [--open] [--tab relay|sessions|memory|overview|assistant|settings]
  prompt-session --session-key <agent:session_id>
  install        [--targets all|claude-code,codex,...] [--binary <path>] [--dry-run] [--no-sync]
  uninstall      [--targets all|...] [--dry-run]
  doctor         [--targets all|...]
  mcp            [status|install|uninstall] [--targets all|...] [--dry-run] [--force]
  update         [--server <url>] [--check] [--force] [--binary <path>]
  init           --server <url> [--token <t>] [--org <slug>] [--employee-id <id>] [--employee-name <name>] [--email <e>] [--department <d>]
  hook           --agent <claude-code|codex|antigravity|workbuddy|cursor> [--event <name>]
  flush          [--once]
  version`,
		`Usage: agent-flow <command> [options]

Global options:
  --lang auto|zh-CN|en   Set CLI and UI language (default: auto-detect OS/env)

Commands:
  login          [--server <url>] [--no-browser] [--no-sync] [--days 30] [--install]
  sync           [--days 30] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--targets all|...] [--list] [--json] [--sessions k1,k2] [--dry-run]
  gui            [--port 0] [--headless] [--silent] [--open] [--tab relay|sessions|memory|overview|assistant|settings]
  prompt-session --session-key <agent:session_id>
  install        [--targets all|claude-code,codex,...] [--binary <path>] [--dry-run] [--no-sync]
  uninstall      [--targets all|...] [--dry-run]
  doctor         [--targets all|...]
  mcp            [status|install|uninstall] [--targets all|...] [--dry-run] [--force]
  update         [--server <url>] [--check] [--force] [--binary <path>]
  init           --server <url> [--token <t>] [--org <slug>] [--employee-id <id>] [--employee-name <name>] [--email <e>] [--department <d>]
  hook           --agent <claude-code|codex|antigravity|workbuddy|cursor> [--event <name>]
  flush          [--once]
  version`,
	))
}
