//go:build windows

package i18n

import "testing"

func TestWindowsPrimaryLangToCode(t *testing.T) {
	if got := windowsPrimaryLangToCode(0x04); got != LangZH {
		t.Fatalf("0x04 => %q, want %q", got, LangZH)
	}
	if got := windowsPrimaryLangToCode(0x09); got != LangEN {
		t.Fatalf("0x09 => %q, want %q", got, LangEN)
	}
	if got := windowsPrimaryLangToCode(0x0c); got != "" {
		t.Fatalf("0x0c => %q, want empty", got)
	}
}
