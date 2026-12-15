package redact

import (
	"strings"
	"testing"
)

func TestRedactSensitiveTokensAndSecrets(t *testing.T) {
	input := strings.Join([]string{
		"openai=sk-proj-1234567890abcdef123456",
		"anthropic=sk-ant-api03-abcdef1234567890",
		"google=AIzaSyD-1234567890abcdef1234567890",
		"github=ghp_1234567890abcdef1234567890abcdef",
		"slack=xoxb-1234567890-abcdef123456",
		"Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def",
		`DB_PASSWORD="super-secret-password"`,
		`api_secret: my_secret_value_123`,
		`"access_token": "tok_secret_value"`,
		"-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----",
	}, "\n")

	got := Text(input)

	for _, leaked := range []string{
		"sk-proj-1234567890",
		"sk-ant-api03",
		"AIzaSyD-",
		"ghp_1234567890",
		"xoxb-1234567890",
		"eyJhbGciOiJIUzI1NiIs",
		"super-secret-password",
		"my_secret_value_123",
		"tok_secret_value",
		"MIIEowIBAAKCAQEAtest",
	} {
		if strings.Contains(got, leaked) {
			t.Fatalf("secret %q leaked in redacted output:\n%s", leaked, got)
		}
	}

	if !strings.Contains(got, "Bearer [REDACTED]") {
		t.Fatalf("expected Bearer [REDACTED] in output: %s", got)
	}
	if !strings.Contains(got, "[REDACTED_PRIVATE_KEY]") {
		t.Fatalf("expected [REDACTED_PRIVATE_KEY] in output: %s", got)
	}
}

func TestRedactPreservesNormalTokenMetrics(t *testing.T) {
	input := `{"input_tokens": 1200, "output_tokens": 350, "summary": "Explain password hashing"}`
	got := Text(input)
	if got != input {
		t.Fatalf("unexpected modification of non-secret text:\ngot:  %s\nwant: %s", got, input)
	}
}

func TestTextWithTerms(t *testing.T) {
	input := "Connect to acme-internal.corp with sk-proj-1234567890abcdef123456 for Project Apollo (emp_9912) and ACME-INTERNAL.CORP"
	terms := []string{
		"   ",
		"acme-internal.corp",
		"re:emp_\\d+",
		"re:[invalid(",
		"re:   ",
	}

	got := TextWithTerms(input, terms)
	for _, leaked := range []string{
		"sk-proj-1234567890",
		"acme-internal.corp",
		"ACME-INTERNAL.CORP",
		"emp_9912",
	} {
		if strings.Contains(got, leaked) {
			t.Fatalf("expected %q to be redacted in %q", leaked, got)
		}
	}
	if !strings.Contains(got, "Project Apollo") {
		t.Fatalf("expected unrelated text preserved in %q", got)
	}
	if strings.Count(got, RedactedPlaceholder) != 4 {
		t.Fatalf("expected 4 [REDACTED] placeholders, got %q", got)
	}
}

func TestTextWithTermsEmptyAndRegexMetaLiterals(t *testing.T) {
	if got := TextWithTerms("", []string{"foo"}); got != "" {
		t.Fatalf("expected empty string, got %q", got)
	}
	input := "Check C++ and foo.bar (v1.0) vs fooXbar"
	got := TextWithTerms(input, []string{"foo.bar", "C++"})
	if got != "Check [REDACTED] and [REDACTED] (v1.0) vs fooXbar" {
		t.Fatalf("literal regex metacharacters not handled cleanly: %q", got)
	}
}

func TestRedactFastPathAllSecretTypesAndCustomRegexCache(t *testing.T) {
	cases := []struct {
		name  string
		in    string
		leaks []string
		want  string
	}{
		{
			name:  "mixed case bearer",
			in:    "Auth: bEaReR super_secret_token_987654",
			leaks: []string{"super_secret_token_987654"},
			want:  "Bearer [REDACTED]",
		},
		{
			name:  "mixed case password kv",
			in:    "Password=my_plain_pass_123;",
			leaks: []string{"my_plain_pass_123"},
			want:  "Password=[REDACTED];",
		},
		{
			name:  "json secret",
			in:    `{"Client_Secret": "cls_99887766"}`,
			leaks: []string{"cls_99887766"},
			want:  `"[REDACTED]"`,
		},
		{
			name:  "github fine-grained pat and aws",
			in:    "gh=github_pat_1234567890abcdef123456 aws=AKIAIOSFODNN7EXAMPLE",
			leaks: []string{"github_pat_1234567890", "AKIAIOSFODNN7EXAMPLE"},
			want:  "[REDACTED]",
		},
		{
			name:  "pem partial header",
			in:    "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIPartial",
			leaks: []string{"MHcCAQEEIPartial"},
			want:  "[REDACTED_PRIVATE_KEY]",
		},
		{
			name:  "benign text unchanged",
			in:    "Refactoring order-service payment callback without secrets or tokens: 42",
			leaks: nil,
			want:  "Refactoring order-service payment callback without secrets or tokens: 42",
		},
	}

	for _, tc := range cases {
		got := Text(tc.in)
		for _, leak := range tc.leaks {
			if strings.Contains(got, leak) {
				t.Fatalf("%s leaked %q in %q", tc.name, leak, got)
			}
		}
		if !strings.Contains(got, tc.want) {
			t.Fatalf("%s: expected %q in %q", tc.name, tc.want, got)
		}
	}

	// Repeat custom regex & literal calls to verify cached regex behavior
	for i := 0; i < 3; i++ {
		out := TextWithTerms("host=SecretHost.Internal id=emp_007 密钥文本", []string{"secrethost.internal", "re:emp_\\d+", "密钥文本"})
		if strings.Contains(out, "SecretHost") || strings.Contains(out, "emp_007") || strings.Contains(out, "密钥文本") {
			t.Fatalf("custom redaction failed on iteration %d: %q", i, out)
		}
	}
}
