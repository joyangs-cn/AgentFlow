package i18n

import (
	"fmt"
	"os"
	"strings"
	"sync"
)

const (
	// LangZH identifies Simplified Chinese UI localization.
	LangZH = "zh-CN"
	// LangEN identifies English UI localization.
	LangEN = "en"

	envOverride = "MODEL_REPORTER_LANG"
)

var (
	prefMu     sync.RWMutex
	explicit   string
	osDetectMu sync.Once
	osDetected string
)

// Normalize converts a raw language/locale tag (for example "en_US.UTF-8",
// "zh-Hans-CN", "zh-TW", "en-GB") into LangZH, LangEN, or "".
// Unrecognized, POSIX/C, empty, and "auto" values return "".
func Normalize(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	// Strip codeset (.UTF-8) and modifier (@euro).
	if idx := strings.IndexAny(s, ".@"); idx >= 0 {
		s = s[:idx]
	}
	s = strings.TrimSpace(strings.ReplaceAll(s, "_", "-"))
	lower := strings.ToLower(s)
	switch lower {
	case "", "auto", "c", "posix":
		return ""
	}
	if lower == "zh" || strings.HasPrefix(lower, "zh-") || strings.HasPrefix(lower, "chinese") {
		return LangZH
	}
	if lower == "en" || strings.HasPrefix(lower, "en-") || strings.HasPrefix(lower, "english") {
		return LangEN
	}
	return ""
}

// ParsePreference validates a persisted/user-configured language preference.
// "auto" and "" normalize to "" (auto-detect). Valid language tags normalize to
// LangZH or LangEN. Unknown non-empty values return ("", false).
func ParsePreference(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "auto") {
		return "", true
	}
	if norm := Normalize(trimmed); norm != "" {
		return norm, true
	}
	return "", false
}

// SetPreference sets the active explicit language preference.
// Passing "" or "auto" clears the override so auto-detection is used.
func SetPreference(pref string) {
	norm := Normalize(pref)
	prefMu.Lock()
	explicit = norm
	prefMu.Unlock()
}

// SyncFromConfig updates the active language preference from a config value.
func SyncFromConfig(cfgLang string) {
	SetPreference(cfgLang)
}

// ConfiguredLanguage returns the active explicit language preference ("", LangZH, or LangEN).
func ConfiguredLanguage() string {
	prefMu.RLock()
	pref := explicit
	prefMu.RUnlock()
	return pref
}

// WithLang temporarily sets the active explicit language preference and returns
// a restore function that restores the prior preference.
func WithLang(lang string) func() {
	prefMu.Lock()
	prev := explicit
	explicit = Normalize(lang)
	prefMu.Unlock()
	return func() {
		prefMu.Lock()
		explicit = prev
		prefMu.Unlock()
	}
}

// DetectSystemLang resolves the OS/environment language in priority order:
// 1. MODEL_REPORTER_LANG
// 2. POSIX locale env vars: LC_ALL, LC_MESSAGES, LANGUAGE (colon-separated), LANG
// 3. OS-native detection (cached once per process)
// 4. Default fallback: LangZH ("zh-CN")
func DetectSystemLang() string {
	if lang := Normalize(os.Getenv(envOverride)); lang != "" {
		return lang
	}
	for _, key := range []string{"LC_ALL", "LC_MESSAGES"} {
		if lang := Normalize(os.Getenv(key)); lang != "" {
			return lang
		}
	}
	if rawList := strings.TrimSpace(os.Getenv("LANGUAGE")); rawList != "" {
		for _, part := range strings.Split(rawList, ":") {
			if lang := Normalize(part); lang != "" {
				return lang
			}
		}
	}
	if lang := Normalize(os.Getenv("LANG")); lang != "" {
		return lang
	}
	if lang := cachedOSLang(); lang != "" {
		return lang
	}
	return LangZH
}

func cachedOSLang() string {
	osDetectMu.Do(func() {
		osDetected = Normalize(detectOSLang())
	})
	return osDetected
}

// Current returns the effective active language (LangZH or LangEN).
// Explicit SetPreference overrides system/environment detection; otherwise
// DetectSystemLang() is resolved dynamically.
func Current() string {
	if pref := ConfiguredLanguage(); pref != "" {
		return pref
	}
	return DetectSystemLang()
}

// IsEnglish reports whether the effective language is LangEN.
func IsEnglish() bool {
	return Current() == LangEN
}

// Pick returns en when the effective language is LangEN, otherwise zh.
func Pick(zh, en string) string {
	if IsEnglish() {
		return en
	}
	return zh
}

// Pickf formats enFmt when the effective language is LangEN, otherwise zhFmt.
func Pickf(zhFmt, enFmt string, args ...any) string {
	return fmt.Sprintf(Pick(zhFmt, enFmt), args...)
}

// ExtractCLILangFlag strips --lang / -lang / --lang=... flags from args anywhere
// before "--" so both `cmd --lang en sub` and `cmd sub --lang en` work uniformly.
func ExtractCLILangFlag(args []string) (lang string, hasFlag bool, rest []string, err error) {
	rest = make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			rest = append(rest, args[i:]...)
			break
		}
		var rawVal string
		matched := false
		switch {
		case a == "--lang" || a == "-lang":
			if i+1 >= len(args) {
				return "", false, nil, fmt.Errorf("%s", Pick("--lang 缺少语言参数（支持: auto, zh-CN, en）", "--lang requires a value (supported: auto, zh-CN, en)"))
			}
			i++
			rawVal = args[i]
			matched = true
		case strings.HasPrefix(a, "--lang="):
			rawVal = strings.TrimPrefix(a, "--lang=")
			matched = true
		case strings.HasPrefix(a, "-lang="):
			rawVal = strings.TrimPrefix(a, "-lang=")
			matched = true
		}
		if !matched {
			rest = append(rest, a)
			continue
		}
		norm, ok := ParsePreference(rawVal)
		if !ok {
			return "", false, nil, fmt.Errorf(Pick("不支持的语言 %q（支持: auto, zh-CN, en）", "unsupported language %q (supported: auto, zh-CN, en)"), rawVal)
		}
		lang = norm
		hasFlag = true
	}
	return lang, hasFlag, rest, nil
}
