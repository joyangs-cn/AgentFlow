package redact

import (
	"regexp"
	"strings"
)

const RedactedPlaceholder = "[REDACTED]"

var (
	// Order matters: more specific token prefixes before generic ones.
	pemFullRe = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	pemHeadRe = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*$`)

	bearerRe = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}`)

	// Common provider secret prefixes.
	skAntRe    = regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{12,}`)
	skGeneric  = regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}`)
	googleAIRe = regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{20,}`)
	githubRe   = regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}`)
	slackRe    = regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{10,}`)
	awsKeyRe   = regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`)

	// JSON key-value secrets: "password": "secret" (note: token does not match tokens).
	jsonSecretRe = regexp.MustCompile(`(?i)("([a-z0-9_]*(?:password|passwd|secret|api_?key|access_?token|auth_?token|refresh_?token|private_?key|client_?secret|credential|bearer_?token|token))"\s*:\s*)"([^"\n]*)"`)

	// Key-value pairs in env/config/text: KEY=value or key: value.
	kvSecretRe = regexp.MustCompile(`(?i)\b([a-z0-9_]*(?:password|passwd|secret|api_?key|access_?token|auth_?token|refresh_?token|private_?key|client_?secret|credential|bearer_?token|token))(\s*[:=]\s*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,;'"]+))`)
)

// Text scrubs API keys, Bearer tokens, PEM private keys, and secret key-value pairs from s.
func Text(s string) string {
	if s == "" {
		return ""
	}
	out := pemFullRe.ReplaceAllString(s, "[REDACTED_PRIVATE_KEY]")
	out = pemHeadRe.ReplaceAllString(out, "[REDACTED_PRIVATE_KEY]")

	out = bearerRe.ReplaceAllString(out, "Bearer "+RedactedPlaceholder)

	out = skAntRe.ReplaceAllString(out, RedactedPlaceholder)
	out = skGeneric.ReplaceAllString(out, RedactedPlaceholder)
	out = googleAIRe.ReplaceAllString(out, RedactedPlaceholder)
	out = githubRe.ReplaceAllString(out, RedactedPlaceholder)
	out = slackRe.ReplaceAllString(out, RedactedPlaceholder)
	out = awsKeyRe.ReplaceAllString(out, RedactedPlaceholder)

	out = jsonSecretRe.ReplaceAllStringFunc(out, func(match string) string {
		sub := jsonSecretRe.FindStringSubmatch(match)
		if len(sub) < 4 || sub[3] == RedactedPlaceholder || sub[3] == "" {
			return match
		}
		return sub[1] + `"` + RedactedPlaceholder + `"`
	})

	out = kvSecretRe.ReplaceAllStringFunc(out, func(match string) string {
		sub := kvSecretRe.FindStringSubmatch(match)
		if len(sub) < 6 {
			return match
		}
		key, sep := sub[1], sub[2]
		switch {
		case sub[3] != "":
			if sub[3] == RedactedPlaceholder {
				return match
			}
			return key + sep + `"` + RedactedPlaceholder + `"`
		case sub[4] != "":
			if sub[4] == RedactedPlaceholder {
				return match
			}
			return key + sep + `'` + RedactedPlaceholder + `'`
		default:
			val := sub[5]
			if val == "" || val == RedactedPlaceholder || strings.HasPrefix(val, `"`) || strings.HasPrefix(val, `'`) {
				return match
			}
			return key + sep + RedactedPlaceholder
		}
	})

	return out
}

// TextWithTerms runs Text(s) first and then redacts each trimmed non-empty custom term.
// Terms prefixed with "re:" are compiled as regular expressions; all other terms are
// replaced using case-insensitive literal matching. Invalid regex patterns are skipped.
func TextWithTerms(s string, customTerms []string) string {
	out := Text(s)
	if out == "" || len(customTerms) == 0 {
		return out
	}

	for _, rawTerm := range customTerms {
		term := strings.TrimSpace(rawTerm)
		if term == "" {
			continue
		}
		if strings.HasPrefix(term, "re:") {
			pattern := strings.TrimSpace(strings.TrimPrefix(term, "re:"))
			if pattern == "" {
				continue
			}
			re, err := regexp.Compile(pattern)
			if err != nil {
				continue
			}
			out = re.ReplaceAllLiteralString(out, RedactedPlaceholder)
			continue
		}
		re := regexp.MustCompile("(?i)" + regexp.QuoteMeta(term))
		out = re.ReplaceAllLiteralString(out, RedactedPlaceholder)
	}

	return out
}
