package assistant

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"modelreporter/agent-flow/internal/installer"
)

type engineSpec struct {
	id                       EngineID
	name                     string
	command                  string
	mcpMode                  string
	supportsResume           bool
	installHint              string
	installCmd               string
	installCmdWin            string
	installURL               string
	installSteps             []string
	loginArgs                []string
	loginCmd                 string
	loginFallbackInteractive bool
	loginSteps               []string
}

func (s engineSpec) resolvedInstallCmd() string {
	if runtime.GOOS == "windows" && strings.TrimSpace(s.installCmdWin) != "" {
		return s.installCmdWin
	}
	return s.installCmd
}

func (s engineSpec) resolvedInstallHint() string {
	if cmd := s.resolvedInstallCmd(); cmd != "" {
		return cmd
	}
	return s.installHint
}

var engineSpecs = []engineSpec{
	{
		id:             EngineClaude,
		name:           "Claude Code",
		command:        "claude",
		mcpMode:        "ephemeral",
		supportsResume: true,
		installHint:    "npm install -g @anthropic-ai/claude-code",
		installCmd:     "npm install -g @anthropic-ai/claude-code",
		installURL:     "https://docs.anthropic.com/en/docs/claude-code/overview",
		installSteps: []string{
			"确认本机已安装 Node.js (v18+)，打开终端执行上方 npm 全局安装命令",
			"安装完成后在终端运行 claude，按引导完成账号登录授权",
			"回到本页面点击「重新检测本地引擎」即可立即发送对话",
		},
		loginArgs:                []string{"auth", "login"},
		loginCmd:                 "claude auth login",
		loginFallbackInteractive: true,
		loginSteps: []string{
			"点击下方「打开本地终端登录」，系统将自动打开终端并运行 claude auth login",
			"若当前版本需要交互式 /login，脚本在子命令失败后会自动打开 claude 交互界面",
			"在浏览器完成 Claude 账号授权后，返回 AgentFlow 点击「已完成登录，立即重试」",
		},
	},
	{
		id:             EngineCodex,
		name:           "Codex",
		command:        "codex",
		mcpMode:        "ephemeral",
		supportsResume: true,
		installHint:    "npm install -g @openai/codex",
		installCmd:     "npm install -g @openai/codex",
		installURL:     "https://github.com/openai/codex",
		installSteps: []string{
			"确认本机已安装 Node.js，打开终端执行上方 npm 全局安装命令",
			"安装完成后在终端运行 codex 并登录 ChatGPT 或配置 OpenAI API",
			"回到本页面点击「重新检测本地引擎」即可开始使用",
		},
		loginArgs:                []string{"login"},
		loginCmd:                 "codex login",
		loginFallbackInteractive: true,
		loginSteps: []string{
			"点击下方「打开本地终端登录」，系统将自动打开终端并运行 codex login",
			"在弹出的浏览器页面完成 ChatGPT / OpenAI 账号授权（或按终端提示完成认证）",
			"登录成功后返回 AgentFlow 点击「已完成登录，立即重试」",
		},
	},
	{
		id:             EngineAntigravity,
		name:           "Antigravity",
		command:        "agy",
		mcpMode:        "managed",
		supportsResume: true,
		installHint:    "在 Antigravity IDE 中执行 Install 'agy' command in PATH",
		installURL:     "https://antigravity.google",
		installSteps: []string{
			"打开 Antigravity IDE 客户端并确保已登录账号",
			"按 ⌘⇧P（Windows 为 Ctrl+Shift+P）打开命令面板",
			"搜索并执行 Shell Command: Install 'agy' command in PATH",
			"回到本页面点击「重新检测本地引擎」（如刚写入 PATH 未生效可重启 AgentFlow）",
		},
		loginArgs:                []string{"login"},
		loginCmd:                 "agy login",
		loginFallbackInteractive: true,
		loginSteps: []string{
			"点击下方「打开本地终端登录」，系统将自动打开终端并运行 agy login",
			"若终端未弹出授权页，请同时打开 Antigravity IDE 客户端并确认已登录账号",
			"登录完成后返回 AgentFlow 点击「已完成登录，立即重试」",
		},
	},
	{
		id:             EngineCursor,
		name:           "Cursor",
		command:        "cursor-agent",
		mcpMode:        "managed",
		supportsResume: true,
		installHint:    "curl https://cursor.com/install -fsSL | bash",
		installCmd:     "curl https://cursor.com/install -fsSL | bash",
		installCmdWin:  "irm 'https://cursor.com/install?win32=true' | iex",
		installURL:     "https://cursor.com/cli",
		installSteps: []string{
			"打开终端（macOS / Linux）或 PowerShell（Windows），执行上方安装命令",
			"安装完成后在终端运行 cursor-agent login 登录 Cursor 账号",
			"回到本页面点击「重新检测本地引擎」即可使用",
		},
		loginArgs:                []string{"login"},
		loginCmd:                 "cursor-agent login",
		loginFallbackInteractive: false,
		loginSteps: []string{
			"点击下方「打开本地终端登录」，系统将自动打开终端并运行 cursor-agent login",
			"在浏览器完成 Cursor 账号授权后，等待终端提示登录成功",
			"返回 AgentFlow 点击「已完成登录，立即重试」",
		},
	},
	{
		id:             EngineWorkBuddy,
		name:           "WorkBuddy / CodeBuddy",
		command:        "codebuddy",
		mcpMode:        "ephemeral",
		supportsResume: false,
		installHint:    "npm install -g @tencent-ai/codebuddy-code",
		installCmd:     "npm install -g @tencent-ai/codebuddy-code",
		installURL:     "https://www.npmjs.com/package/@tencent-ai/codebuddy-code",
		installSteps: []string{
			"确认本机已安装 Node.js，打开终端执行上方 npm 全局安装命令",
			"安装完成后在终端运行 codebuddy 并完成登录授权",
			"回到本页面点击「重新检测本地引擎」即可使用",
		},
		loginArgs:                nil,
		loginCmd:                 "codebuddy",
		loginFallbackInteractive: false,
		loginSteps: []string{
			"点击下方「打开本地终端登录」，系统将自动打开终端并启动 codebuddy",
			"在交互界面中按引导完成账号或密钥登录授权",
			"登录成功后返回 AgentFlow 点击「已完成登录，立即重试」",
		},
	},
}

var cursorVerifyCache sync.Map // binary path -> bool

// NormalizeEngineID normalizes user-supplied engine identifiers.
func NormalizeEngineID(raw string) EngineID {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "claude", "claude-code":
		return EngineClaude
	case "codex":
		return EngineCodex
	case "agy", "antigravity":
		return EngineAntigravity
	case "cursor", "cursor-agent", "agent":
		return EngineCursor
	case "workbuddy", "codebuddy", "workbuddy-ai":
		return EngineWorkBuddy
	default:
		return EngineID(strings.ToLower(strings.TrimSpace(raw)))
	}
}

// IsValidEngine reports whether id is one of the 5 supported engines.
func IsValidEngine(id EngineID) bool {
	for _, spec := range engineSpecs {
		if spec.id == id {
			return true
		}
	}
	return false
}

// EngineDisplayName returns the human-readable name for an engine ID.
func EngineDisplayName(id EngineID) string {
	for _, spec := range engineSpecs {
		if spec.id == id {
			return spec.name
		}
	}
	return string(id)
}

// EngineLoginSpec returns the login command, arguments, interactive fallback flag, and user steps for an engine.
func EngineLoginSpec(id EngineID) (loginCmd string, loginArgs []string, fallbackInteractive bool, steps []string, ok bool) {
	norm := NormalizeEngineID(string(id))
	for _, spec := range engineSpecs {
		if spec.id == norm {
			return spec.loginCmd, append([]string(nil), spec.loginArgs...), spec.loginFallbackInteractive, append([]string(nil), spec.loginSteps...), true
		}
	}
	return "", nil, false, nil, false
}

// DetectEngines inspects local PATH and common user bin directories for the 5 AI CLI tools.
func DetectEngines(userHome string, hookTargets []installer.DoctorItem, mcpCfg MCPConfig) []EngineInfo {
	hookInstalled := make(map[EngineID]bool, len(hookTargets))
	for _, item := range hookTargets {
		hookInstalled[EngineID(item.Target)] = item.Installed
	}

	out := make([]EngineInfo, 0, len(engineSpecs))
	for _, spec := range engineSpecs {
		bin := FindEngineBinary(spec.id, userHome)
		avail := bin != ""
		mcpConfigured := false
		if spec.mcpMode == "ephemeral" {
			mcpConfigured = mcpCfg.Configured
		} else {
			mcpConfigured = CheckManagedMCPConfigured(spec.id, userHome)
		}
		out = append(out, EngineInfo{
			ID:             spec.id,
			Name:           spec.name,
			Command:        spec.command,
			BinaryPath:     bin,
			Available:      avail,
			HookInstalled:  hookInstalled[spec.id],
			MCPMode:        spec.mcpMode,
			MCPConfigured:  mcpConfigured,
			InstallHint:    spec.resolvedInstallHint(),
			InstallCmd:     spec.resolvedInstallCmd(),
			InstallURL:     spec.installURL,
			InstallSteps:   append([]string(nil), spec.installSteps...),
			LoginCmd:       spec.loginCmd,
			LoginSteps:     append([]string(nil), spec.loginSteps...),
			SupportsResume: spec.supportsResume,
		})
	}
	return out
}

// PickDefaultEngine selects the best available engine given a preferred EngineID.
func PickDefaultEngine(engines []EngineInfo, preferred EngineID) EngineID {
	if preferred != "" {
		for _, e := range engines {
			if e.ID == preferred && e.Available {
				return e.ID
			}
		}
	}
	for _, e := range engines {
		if e.Available && e.HookInstalled {
			return e.ID
		}
	}
	for _, e := range engines {
		if e.Available {
			return e.ID
		}
	}
	return ""
}

// FindEngineBinary locates the executable for an engine in PATH or standard user bin dirs.
func FindEngineBinary(id EngineID, userHome string) string {
	candidates := candidateBinaryNames(id)
	searchDirs := commonBinDirs(userHome)

	if id == EngineCursor {
		// Always prefer explicit cursor-agent binary over generic "agent".
		if p := lookupExecutable("cursor-agent", searchDirs); p != "" {
			return p
		}
		if p := lookupExecutable("agent", searchDirs); p != "" && isCursorAgentBinary(p) {
			return p
		}
		return ""
	}

	for _, name := range candidates {
		if p := lookupExecutable(name, searchDirs); p != "" {
			return p
		}
	}
	return ""
}

func candidateBinaryNames(id EngineID) []string {
	if runtime.GOOS == "windows" {
		switch id {
		case EngineClaude:
			return []string{"claude.exe", "claude.cmd", "claude"}
		case EngineCodex:
			return []string{"codex.exe", "codex.cmd", "codex"}
		case EngineAntigravity:
			return []string{"agy.exe", "agy.cmd", "agy"}
		case EngineCursor:
			return []string{"cursor-agent.exe", "cursor-agent.cmd", "cursor-agent", "agent.exe", "agent.cmd", "agent"}
		case EngineWorkBuddy:
			return []string{"codebuddy.exe", "codebuddy.cmd", "codebuddy"}
		}
	}
	switch id {
	case EngineClaude:
		return []string{"claude"}
	case EngineCodex:
		return []string{"codex"}
	case EngineAntigravity:
		return []string{"agy"}
	case EngineCursor:
		return []string{"cursor-agent", "agent"}
	case EngineWorkBuddy:
		return []string{"codebuddy"}
	default:
		return nil
	}
}

func lookupExecutable(name string, extraDirs []string) string {
	if p, err := exec.LookPath(name); err == nil && isRegularFile(p) {
		return p
	}
	for _, dir := range extraDirs {
		if dir == "" {
			continue
		}
		p := filepath.Join(dir, name)
		if isRegularFile(p) {
			return p
		}
	}
	return ""
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func isCursorAgentBinary(binPath string) bool {
	lower := strings.ToLower(filepath.ToSlash(binPath))
	base := strings.ToLower(filepath.Base(binPath))
	if strings.Contains(base, "cursor") || strings.Contains(lower, "/.cursor/") || strings.Contains(lower, "/cursor.app/") {
		return true
	}
	if cached, ok := cursorVerifyCache.Load(binPath); ok {
		if b, ok2 := cached.(bool); ok2 {
			return b
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "--help")
	cmd.Env = append(os.Environ(), "AGENT_FLOW_INTERNAL=1", "PATH="+EnrichedPATH(binPath, ""))
	configureNoWindowCmd(cmd)
	out, err := cmd.CombinedOutput()
	verified := err == nil && strings.Contains(strings.ToLower(string(out)), "cursor")
	cursorVerifyCache.Store(binPath, verified)
	return verified
}

func commonBinDirs(userHome string) []string {
	var dirs []string
	if userHome != "" {
		dirs = append(dirs,
			filepath.Join(userHome, ".local", "bin"),
			filepath.Join(userHome, ".npm-global", "bin"),
			filepath.Join(userHome, ".nvm", "current", "bin"),
		)
		// Add latest nvm node version bin directory if present (common on macOS).
		nvmBase := filepath.Join(userHome, ".nvm", "versions", "node")
		if entries, err := os.ReadDir(nvmBase); err == nil {
			var vers []string
			for _, e := range entries {
				if e.IsDir() && strings.HasPrefix(e.Name(), "v") {
					vers = append(vers, e.Name())
				}
			}
			sort.Sort(sort.Reverse(sort.StringSlice(vers)))
			for _, v := range vers {
				dirs = append(dirs, filepath.Join(nvmBase, v, "bin"))
			}
		}
		dirs = append(dirs,
			filepath.Join(userHome, ".volta", "bin"),
			filepath.Join(userHome, ".cargo", "bin"),
			filepath.Join(userHome, ".claude", "local"),
			filepath.Join(userHome, ".antigravity", "antigravity", "bin"),
		)
	}
	if runtime.GOOS == "windows" {
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			dirs = append(dirs, filepath.Join(appData, "npm"))
		}
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			dirs = append(dirs,
				filepath.Join(localAppData, "pnpm"),
				filepath.Join(localAppData, "Microsoft", "WindowsApps"),
			)
		}
	} else {
		dirs = append(dirs, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin")
	}
	return dirs
}

// EnrichedPATH builds a PATH suitable for spawning Node/CLI tools from GUI apps (e.g., macOS .app).
func EnrichedPATH(binaryPath, userHome string) string {
	var parts []string
	seen := make(map[string]bool)
	add := func(dir string) {
		trimmed := strings.TrimSpace(dir)
		if trimmed == "" {
			return
		}
		clean := filepath.Clean(trimmed)
		key := clean
		if runtime.GOOS == "windows" {
			key = strings.ToLower(clean)
		}
		if !seen[key] {
			seen[key] = true
			parts = append(parts, clean)
		}
	}

	if binaryPath != "" {
		add(filepath.Dir(binaryPath))
	}
	for _, d := range commonBinDirs(userHome) {
		add(d)
	}
	for _, d := range filepath.SplitList(os.Getenv("PATH")) {
		add(d)
	}
	return strings.Join(parts, string(os.PathListSeparator))
}
