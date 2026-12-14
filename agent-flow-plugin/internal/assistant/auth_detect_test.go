package assistant

import (
	"strings"
	"testing"
)

func TestDetectAuthRequiredPositiveAllEngines(t *testing.T) {
	cases := []struct {
		name        string
		engine      EngineID
		errStr      string
		content     string
		stderr      string
		wantLogin   string
		wantURLSub  string
	}{
		{
			name:      "claude invalid api key stdout prompt",
			engine:    EngineClaude,
			content:   "Invalid API key · Please run /login",
			wantLogin: "claude auth login",
		},
		{
			name:      "claude oauth expired in stderr",
			engine:    EngineClaude,
			errStr:    "Claude Code 退出异常 (exit status 1)",
			stderr:    "OAuth token has expired. Please run claude auth login.",
			wantLogin: "claude auth login",
		},
		{
			name:       "codex not logged in with url",
			engine:     EngineCodex,
			errStr:     "Codex 退出异常",
			stderr:     "Error: Not logged in. Please run `codex login` or visit https://auth.openai.com/device to sign in.",
			wantLogin:  "codex login",
			wantURLSub: "https://auth.openai.com/device",
		},
		{
			name:      "antigravity unauthenticated",
			engine:    EngineAntigravity,
			errStr:    "401 Unauthorized: Please sign in to Antigravity",
			wantLogin: "agy login",
		},
		{
			name:      "cursor login required",
			engine:    EngineCursor,
			stderr:    "Authentication required: run cursor-agent login first",
			wantLogin: "cursor-agent login",
		},
		{
			name:      "workbuddy chinese login prompt",
			engine:    EngineWorkBuddy,
			content:   "当前账号未登录，请先登录后重试",
			wantLogin: "codebuddy",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := DetectAuthRequired(tc.engine, tc.errStr, tc.content, tc.stderr)
			if !req.Required {
				t.Fatalf("expected Required=true, got false")
			}
			if req.LoginCmd != tc.wantLogin {
				t.Fatalf("LoginCmd=%q, want %q", req.LoginCmd, tc.wantLogin)
			}
			if req.Reason == "" {
				t.Fatalf("expected non-empty Reason")
			}
			if tc.wantURLSub != "" && req.LoginURL != tc.wantURLSub {
				t.Fatalf("LoginURL=%q, want %q", req.LoginURL, tc.wantURLSub)
			}
		})
	}
}

func TestDetectAuthRequiredAvoidsFalsePositives(t *testing.T) {
	// Normal long AI reply discussing OAuth / login code should never trigger auth prompt.
	longReply := strings.Repeat("在这段登录认证示例代码中，当用户未登录或遇到 401 Unauthorized 时会重定向到 /login 页面。", 10)
	if len([]rune(longReply)) <= 400 {
		t.Fatalf("test fixture too short")
	}
	req := DetectAuthRequired(EngineClaude, "", longReply, "")
	if req.Required {
		t.Fatalf("long normal reply must not trigger auth required, got %+v", req)
	}

	// Short benign reply mentioning a technical word without login-prompt wording.
	shortBenign := "已完成今日日报整理：修复了登录页样式对齐问题。"
	req2 := DetectAuthRequired(EngineCodex, "", shortBenign, "")
	if req2.Required {
		t.Fatalf("benign short reply must not trigger auth required, got %+v", req2)
	}

	// Generic network error must not trigger auth required.
	req3 := DetectAuthRequired(EngineCursor, "cursor-agent 退出异常: dial tcp: connection refused", "", "connection timed out")
	if req3.Required {
		t.Fatalf("network error must not trigger auth required, got %+v", req3)
	}
}

func TestBuildPOSIXLoginScriptEscapingAndFallback(t *testing.T) {
	bin := "/Users/alice/My Tools/O'Brien/claude"
	pathEnv := "/Users/alice/My Tools/O'Brien:/usr/local/bin"

	script := BuildPOSIXLoginScript(EngineClaude, bin, pathEnv)
	if !strings.HasPrefix(script, "#!/usr/bin/env bash\n") {
		t.Fatalf("missing bash shebang")
	}
	if !strings.Contains(script, "unset AGENT_FLOW_INTERNAL") {
		t.Fatalf("must unset AGENT_FLOW_INTERNAL")
	}
	if !strings.Contains(script, `'auth' 'login'`) {
		t.Fatalf("missing login args in script:\n%s", script)
	}
	if !strings.Contains(script, `'"'"'`) {
		t.Fatalf("expected single-quote escaping for apostrophe in path:\n%s", script)
	}
	// Claude has interactive fallback when `auth login` fails.
	if !strings.Contains(script, `if [ "$rc" -ne 0 ]`) {
		t.Fatalf("expected interactive fallback block for claude:\n%s", script)
	}

	// Cursor has no interactive fallback.
	cursorScript := BuildPOSIXLoginScript(EngineCursor, "/usr/local/bin/cursor-agent", "/usr/local/bin")
	if strings.Contains(cursorScript, `if [ "$rc" -ne 0 ]`) {
		t.Fatalf("cursor should not include interactive fallback:\n%s", cursorScript)
	}
}

func TestBuildWindowsLoginScriptCmdBatchAndCRLF(t *testing.T) {
	bin := `C:\Users\Alice\AppData\Roaming\npm\codex.cmd`
	pathEnv := `C:\Users\Alice\AppData\Roaming\npm;C:\Windows\System32`

	script := BuildWindowsLoginScript(EngineCodex, bin, pathEnv)
	if !strings.Contains(script, "\r\n") {
		t.Fatalf("expected CRLF line endings")
	}
	if !strings.Contains(script, `call "C:\Users\Alice\AppData\Roaming\npm\codex.cmd" login`) {
		t.Fatalf("expected call prefix for .cmd wrapper:\n%s", script)
	}
	if !strings.Contains(script, "set AGENT_FLOW_INTERNAL=") {
		t.Fatalf("must clear AGENT_FLOW_INTERNAL")
	}
	if !strings.Contains(script, "if not \"%RC%\"==\"0\"") {
		t.Fatalf("expected interactive fallback for codex:\n%s", script)
	}
	if !strings.Contains(script, "pause") {
		t.Fatalf("expected pause at end of windows script")
	}
}

func TestEngineLoginSpecAndDetectEngines(t *testing.T) {
	for _, id := range AllEngines {
		cmd, _, _, steps, ok := EngineLoginSpec(id)
		if !ok || cmd == "" || len(steps) == 0 {
			t.Fatalf("incomplete EngineLoginSpec for %s: ok=%v cmd=%q steps=%v", id, ok, cmd, steps)
		}
	}
	engines := DetectEngines(t.TempDir(), nil, MCPConfig{})
	if len(engines) != len(AllEngines) {
		t.Fatalf("expected %d engines, got %d", len(AllEngines), len(engines))
	}
	for _, e := range engines {
		if e.LoginCmd == "" || len(e.LoginSteps) == 0 {
			t.Fatalf("DetectEngines missing LoginCmd/LoginSteps for %s: %+v", e.ID, e)
		}
	}
}
