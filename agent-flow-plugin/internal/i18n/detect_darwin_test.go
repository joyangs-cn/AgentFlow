//go:build darwin

package i18n

import "testing"

func TestParseAppleLanguages(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{raw: "(\n    \"en-US\",\n    \"zh-Hans-CN\"\n)\n", want: LangEN},
		{raw: "(\n    \"zh-Hans-CN\",\n    \"en-US\"\n)\n", want: LangZH},
		{raw: "(\n    \"fr-FR\",\n    \"en-US\"\n)\n", want: ""},
		{raw: "", want: ""},
	}
	for _, tc := range cases {
		if got := parseAppleLanguages(tc.raw); got != tc.want {
			t.Errorf("parseAppleLanguages(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}
