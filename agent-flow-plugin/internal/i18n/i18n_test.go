package i18n

import (
	"runtime"
	"testing"
)

func clearLocaleEnvs(t *testing.T) {
	t.Helper()
	for _, k := range []string{envOverride, "LC_ALL", "LC_MESSAGES", "LANGUAGE", "LANG"} {
		t.Setenv(k, "")
	}
}

func TestNormalize(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{in: "", want: ""},
		{in: "auto", want: ""},
		{in: "AUTO", want: ""},
		{in: "C", want: ""},
		{in: "C.UTF-8", want: ""},
		{in: "POSIX", want: ""},
		{in: "fr_FR.UTF-8", want: ""},
		{in: "ja-JP", want: ""},
		{in: "en", want: LangEN},
		{in: "EN", want: LangEN},
		{in: "en_US.UTF-8", want: LangEN},
		{in: "en-GB", want: LangEN},
		{in: "en_AU@euro", want: LangEN},
		{in: "zh", want: LangZH},
		{in: "zh-CN", want: LangZH},
		{in: "zh_CN.UTF-8", want: LangZH},
		{in: "zh_Hans_CN", want: LangZH},
		{in: "zh-Hans-CN", want: LangZH},
		{in: "zh-TW", want: LangZH},
		{in: "zh-HK", want: LangZH},
		{in: "zh_SG", want: LangZH},
	}
	for _, tc := range cases {
		if got := Normalize(tc.in); got != tc.want {
			t.Errorf("Normalize(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestParsePreference(t *testing.T) {
	if lang, ok := ParsePreference(""); !ok || lang != "" {
		t.Fatalf("ParsePreference(\"\") = (%q, %v), want (\"\", true)", lang, ok)
	}
	if lang, ok := ParsePreference("auto"); !ok || lang != "" {
		t.Fatalf("ParsePreference(\"auto\") = (%q, %v), want (\"\", true)", lang, ok)
	}
	if lang, ok := ParsePreference("en_US"); !ok || lang != LangEN {
		t.Fatalf("ParsePreference(\"en_US\") = (%q, %v), want (\"en\", true)", lang, ok)
	}
	if lang, ok := ParsePreference("zh-CN"); !ok || lang != LangZH {
		t.Fatalf("ParsePreference(\"zh-CN\") = (%q, %v), want (\"zh-CN\", true)", lang, ok)
	}
	if lang, ok := ParsePreference("fr-FR"); ok || lang != "" {
		t.Fatalf("ParsePreference(\"fr-FR\") = (%q, %v), want (\"\", false)", lang, ok)
	}
}

func TestDetectSystemLangPrecedence(t *testing.T) {
	SetPreference("")
	t.Cleanup(func() { SetPreference("") })
	clearLocaleEnvs(t)

	t.Setenv("LANG", "zh_CN.UTF-8")
	if got := DetectSystemLang(); got != LangZH {
		t.Fatalf("LANG=zh_CN.UTF-8 => %q, want %q", got, LangZH)
	}

	t.Setenv("LANGUAGE", "fr_FR:en_US:zh_CN")
	if got := DetectSystemLang(); got != LangEN {
		t.Fatalf("LANGUAGE=fr_FR:en_US:zh_CN => %q, want %q", got, LangEN)
	}

	t.Setenv("LC_MESSAGES", "zh-TW")
	if got := DetectSystemLang(); got != LangZH {
		t.Fatalf("LC_MESSAGES=zh-TW => %q, want %q", got, LangZH)
	}

	t.Setenv("LC_ALL", "en_GB.UTF-8")
	if got := DetectSystemLang(); got != LangEN {
		t.Fatalf("LC_ALL=en_GB.UTF-8 => %q, want %q", got, LangEN)
	}

	t.Setenv(envOverride, "zh-CN")
	if got := DetectSystemLang(); got != LangZH {
		t.Fatalf("%s=zh-CN => %q, want %q", envOverride, got, LangZH)
	}

	// Explicit preference overrides env detection.
	SetPreference("en")
	if got := Current(); got != LangEN {
		t.Fatalf("Current() with explicit en => %q, want %q", got, LangEN)
	}
	if !IsEnglish() {
		t.Fatal("IsEnglish() expected true")
	}
	if got := Pick("中文", "English"); got != "English" {
		t.Fatalf("Pick() = %q, want English", got)
	}
	if got := Pickf("计数 %d", "Count %d", 3); got != "Count 3" {
		t.Fatalf("Pickf() = %q, want Count 3", got)
	}

	// Clearing preference back to auto resumes env/OS detection.
	SetPreference("auto")
	if ConfiguredLanguage() != "" {
		t.Fatalf("ConfiguredLanguage() after auto = %q, want empty", ConfiguredLanguage())
	}
	if got := Current(); got != LangZH {
		t.Fatalf("Current() after clearing to auto => %q, want %q", got, LangZH)
	}
}

func TestWithLang(t *testing.T) {
	SetPreference("zh-CN")
	t.Cleanup(func() { SetPreference("") })

	restore := WithLang("en")
	if Current() != LangEN {
		t.Fatalf("WithLang(\"en\") Current() = %q, want %q", Current(), LangEN)
	}
	restore()
	if Current() != LangZH {
		t.Fatalf("after restore Current() = %q, want %q", Current(), LangZH)
	}
}

func TestExtractCLILangFlag(t *testing.T) {
	lang, ok, rest, err := ExtractCLILangFlag([]string{"--lang", "en", "status", "--json"})
	if err != nil || !ok || lang != LangEN || len(rest) != 2 || rest[0] != "status" {
		t.Fatalf("ExtractCLILangFlag before subcmd failed: lang=%q ok=%v rest=%v err=%v", lang, ok, rest, err)
	}

	lang, ok, rest, err = ExtractCLILangFlag([]string{"doctor", "--lang=zh-CN", "--targets", "codex"})
	if err != nil || !ok || lang != LangZH || len(rest) != 3 || rest[0] != "doctor" {
		t.Fatalf("ExtractCLILangFlag after subcmd failed: lang=%q ok=%v rest=%v err=%v", lang, ok, rest, err)
	}

	lang, ok, rest, err = ExtractCLILangFlag([]string{"tray", "--headless", "--lang", "auto"})
	if err != nil || !ok || lang != "" || len(rest) != 2 {
		t.Fatalf("ExtractCLILangFlag auto failed: lang=%q ok=%v rest=%v err=%v", lang, ok, rest, err)
	}

	if _, _, _, err := ExtractCLILangFlag([]string{"status", "--lang", "fr"}); err == nil {
		t.Fatal("expected error for unsupported language")
	}
	if _, _, _, err := ExtractCLILangFlag([]string{"status", "--lang"}); err == nil {
		t.Fatal("expected error for missing --lang value")
	}
}

func TestPlatformHelpers(t *testing.T) {
	// Ensure detectOSLang runs cleanly without panic on the current platform.
	got := cachedOSLang()
	if got != "" && got != LangZH && got != LangEN {
		t.Fatalf("cachedOSLang() on %s returned unexpected %q", runtime.GOOS, got)
	}
}
