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
	id             EngineID
	name           string
	command        string
	mcpMode        string
	supportsResume bool
	installHint    string
}

var engineSpecs = []engineSpec{
	{
		id:             EngineClaude,
		name:           "Claude Code",
		command:        "claude",
		mcpMode:        "ephemeral",
		supportsResume: true,
		installHint:    "npm install -g @anthropic-ai/claude-code",
	},
	{
		id:             EngineCodex,
		name:           "Codex",
		command:        "codex",
		mcpMode:        "ephemeral",
		supportsResume: true,
		installHint:    "npm install -g @openai/codex",
	},
	{
		id:             EngineAntigravity,
		name:           "Antigravity",
		command:        "agy",
		mcpMode:        "managed",
		supportsResume: true,
		installHint:    "在 Antigravity IDE 中执行 Install 'agy' command in PATH",
	},
	{
		id:             EngineCursor,
		name:           "Cursor",
		command:        "cursor-agent",
		mcpMode:        "managed",
		supportsResume: true,
		installHint:    "curl https://cursor.com/install -fsSL | bash",
	},
	{
		id:             EngineWorkBuddy,
		name:           "WorkBuddy / CodeBuddy",
		command:        "codebuddy",
		mcpMode:        "ephemeral",
		supportsResume: false,
		installHint:    "npm install -g @tencent-ai/codebuddy-code",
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
			InstallHint:    spec.installHint,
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
