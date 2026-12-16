//go:build !darwin && !windows

package i18n

import (
	"os"
	"strings"
)

func detectOSLang() string {
	for _, path := range []string{"/etc/locale.conf", "/etc/default/locale"} {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if lang := parseLocaleFileContent(string(data)); lang != "" {
			return lang
		}
	}
	return ""
}

func parseLocaleFileContent(content string) string {
	vals := make(map[string]string)
	for _, line := range strings.Split(content, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "export ") {
			trimmed = strings.TrimSpace(strings.TrimPrefix(trimmed, "export "))
		}
		k, v, ok := strings.Cut(trimmed, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		v = strings.Trim(v, `"'`)
		vals[k] = v
	}
	for _, key := range []string{"LC_ALL", "LC_MESSAGES"} {
		if lang := Normalize(vals[key]); lang != "" {
			return lang
		}
	}
	if rawList := strings.TrimSpace(vals["LANGUAGE"]); rawList != "" {
		for _, part := range strings.Split(rawList, ":") {
			if lang := Normalize(part); lang != "" {
				return lang
			}
		}
	}
	if lang := Normalize(vals["LANG"]); lang != "" {
		return lang
	}
	return ""
}
