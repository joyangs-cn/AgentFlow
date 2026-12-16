//go:build darwin

package i18n

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

func detectOSLang() string {
	ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
	defer cancel()

	if out, err := exec.CommandContext(ctx, "defaults", "read", "-g", "AppleLanguages").Output(); err == nil {
		if lang := parseAppleLanguages(string(out)); lang != "" {
			return lang
		}
	}

	ctx2, cancel2 := context.WithTimeout(context.Background(), 1200*time.Millisecond)
	defer cancel2()

	if out, err := exec.CommandContext(ctx2, "defaults", "read", "-g", "AppleLocale").Output(); err == nil {
		if lang := Normalize(string(out)); lang != "" {
			return lang
		}
	}

	return ""
}

func parseAppleLanguages(out string) string {
	for _, line := range strings.Split(out, "\n") {
		trimmed := strings.TrimSpace(line)
		trimmed = strings.Trim(trimmed, "(),\"")
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == "" {
			continue
		}
		// Evaluate only the user's primary preferred language first.
		return Normalize(trimmed)
	}
	return ""
}
