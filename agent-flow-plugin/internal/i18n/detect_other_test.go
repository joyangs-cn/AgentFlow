//go:build !darwin && !windows

package i18n

import "testing"

func TestParseLocaleFileContent(t *testing.T) {
	cases := []struct {
		content string
		want    string
	}{
		{content: "# comment\nLANG=\"en_US.UTF-8\"\n", want: LangEN},
		{content: "LANG='en_US.UTF-8'\nLC_ALL=\"zh_CN.UTF-8\"\n", want: LangZH},
		{content: "LANGUAGE=fr_FR:en_GB:zh_CN\n", want: LangEN},
		{content: "LANG=C.UTF-8\n", want: ""},
	}
	for _, tc := range cases {
		if got := parseLocaleFileContent(tc.content); got != tc.want {
			t.Errorf("parseLocaleFileContent(%q) = %q, want %q", tc.content, got, tc.want)
		}
	}
}
