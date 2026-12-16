package assistant

import (
	"regexp"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
)

// AuthRequirement describes a detected CLI authentication/login requirement.
type AuthRequirement struct {
	Required bool     `json:"required"`
	Engine   EngineID `json:"engine,omitempty"`
	Reason   string   `json:"reason,omitempty"`
	LoginCmd string   `json:"login_cmd,omitempty"`
	LoginURL string   `json:"login_url,omitempty"`
}

var authErrorPatterns = []string{
	"not logged in",
	"please log in",
	"please login",
	"please sign in",
	"must be logged in",
	"login required",
	"authentication required",
	"not authenticated",
	"unauthenticated",
	"please run /login",
	"run /login",
	"claude login",
	"claude auth login",
	"codex login",
	"cursor-agent login",
	"agent login",
	"agy login",
	"codebuddy login",
	"invalid api key",
	"invalid_api_key",
	"missing api key",
	"no api key",
	"api key not set",
	"api_key_invalid",
	"anthropic_api_key",
	"openai_api_key",
	"cursor_api_key",
	"oauth token has expired",
	"token has expired",
	"token expired",
	"session expired",
	"credentials expired",
	"authentication_error",
	"401 unauthorized",
	"status 401",
	"http 401",
	"请先登录",
	"未登录",
	"需要登录",
	"登录已过期",
	"登录失效",
	"重新登录",
	"授权已过期",
	"请完成登录",
}

// Strict patterns allowed when stdout has no explicit error exit/stderr, so normal long AI answers
// mentioning auth concepts do not false-trigger login guidance.
var authStdoutPromptPatterns = []string{
	"please run /login",
	"not logged in",
	"please log in",
	"please login",
	"please sign in",
	"must be logged in",
	"login required",
	"authentication required",
	"invalid api key",
	"oauth token has expired",
	"token has expired",
	"please run 'codex login'",
	"please run `codex login`",
	"run `codex login`",
	"cursor-agent login",
	"claude auth login",
	"agy login",
	"codebuddy login",
	"请先登录",
	"未登录",
	"需要登录",
	"登录已过期",
	"登录失效",
	"请完成登录",
}

var httpsURLPattern = regexp.MustCompile(`https://[^\s"'<>)\]]+`)

// DetectAuthRequired inspects error, stderr, and short stdout responses from a local AI CLI
// to determine whether the failure is caused by missing or expired CLI authentication.
func DetectAuthRequired(engine EngineID, errStr, content, stderr string) AuthRequirement {
	normEngine := NormalizeEngineID(string(engine))
	errText := strings.TrimSpace(errStr)
	stderrText := strings.TrimSpace(stderr)
	contentText := strings.TrimSpace(content)

	matched := false
	combinedErrLower := strings.ToLower(strings.TrimSpace(errText + "\n" + stderrText))
	if combinedErrLower != "" {
		for _, pat := range authErrorPatterns {
			if strings.Contains(combinedErrLower, pat) {
				matched = true
				break
			}
		}
	}

	if !matched && contentText != "" && len([]rune(contentText)) <= 400 {
		contentLower := strings.ToLower(contentText)
		if errText != "" || stderrText != "" {
			for _, pat := range authErrorPatterns {
				if strings.Contains(contentLower, pat) {
					matched = true
					break
				}
			}
		} else {
			for _, pat := range authStdoutPromptPatterns {
				if strings.Contains(contentLower, pat) {
					matched = true
					break
				}
			}
		}
	}

	if !matched {
		return AuthRequirement{Required: false}
	}

	loginCmd, _, _, _, ok := EngineLoginSpec(normEngine)
	if !ok {
		loginCmd = ""
	}
	name := EngineDisplayName(normEngine)
	if strings.TrimSpace(name) == "" {
		name = "AI CLI"
	}

	loginURL := extractFirstHTTPSURL(errText, stderrText, contentText)

	return AuthRequirement{
		Required: true,
		Engine:   normEngine,
		Reason:   i18n.Pickf("本地 %s 尚未登录或授权已过期，请在终端完成登录后重试", "Local %s is not signed in or authorization has expired. Please sign in via terminal and retry.", name),
		LoginCmd: loginCmd,
		LoginURL: loginURL,
	}
}

func extractFirstHTTPSURL(parts ...string) string {
	for _, part := range parts {
		if part == "" {
			continue
		}
		if match := httpsURLPattern.FindString(part); match != "" {
			clean := strings.TrimRight(match, ".,;:!?")
			if strings.HasPrefix(clean, "https://") {
				return clean
			}
		}
	}
	return ""
}
