package redact

import (
	"regexp"
	"strings"
	"sync"
)

var customRedactRegexCache sync.Map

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
	out := s
	if strings.Contains(out, "PRIVATE KEY-----") {
		out = pemFullRe.ReplaceAllString(out, "[REDACTED_PRIVATE_KEY]")
		out = pemHeadRe.ReplaceAllString(out, "[REDACTED_PRIVATE_KEY]")
	}
	if containsFoldASCII(out, "bearer") {
		out = bearerRe.ReplaceAllString(out, "Bearer "+RedactedPlaceholder)
	}
	if strings.Contains(out, "sk-ant-") {
		out = skAntRe.ReplaceAllString(out, RedactedPlaceholder)
	}
	if strings.Contains(out, "sk-") {
		out = skGeneric.ReplaceAllString(out, RedactedPlaceholder)
	}
	if strings.Contains(out, "AIza") {
		out = googleAIRe.ReplaceAllString(out, RedactedPlaceholder)
	}
	if containsAnySubstring(out, "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_") {
		out = githubRe.ReplaceAllString(out, RedactedPlaceholder)
	}
	if strings.Contains(out, "xox") {
		out = slackRe.ReplaceAllString(out, RedactedPlaceholder)
	}
	if strings.Contains(out, "AKIA") {
		out = awsKeyRe.ReplaceAllString(out, RedactedPlaceholder)
	}

	hasKeyword := false
	hasKeywordChecked := false
	checkSecretKeyword := func(txt string) bool {
		if !hasKeywordChecked {
			hasKeyword = hasAnySecretKeywordFold(txt)
			hasKeywordChecked = true
		}
		return hasKeyword
	}

	if strings.Contains(out, ":") && strings.Contains(out, `"`) && checkSecretKeyword(out) {
		out = jsonSecretRe.ReplaceAllStringFunc(out, func(match string) string {
			sub := jsonSecretRe.FindStringSubmatch(match)
			if len(sub) < 4 || sub[3] == RedactedPlaceholder || sub[3] == "" {
				return match
			}
			return sub[1] + `"` + RedactedPlaceholder + `"`
		})
	}

	if strings.ContainsAny(out, ":=") && checkSecretKeyword(out) {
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
	}

	return out
}

func containsAnySubstring(s string, subs ...string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

func containsFoldASCII(s, lowerSub string) bool {
	n := len(lowerSub)
	if n == 0 {
		return true
	}
	if len(s) < n {
		return false
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		matched := true
		for j := 0; j < n; j++ {
			c := s[i+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != lowerSub[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func hasAnySecretKeywordFold(s string) bool {
	return containsFoldASCII(s, "password") ||
		containsFoldASCII(s, "passwd") ||
		containsFoldASCII(s, "secret") ||
		containsFoldASCII(s, "key") ||
		containsFoldASCII(s, "token") ||
		containsFoldASCII(s, "credential")
}

func cachedCustomRegexp(cacheKey, pattern string) (*regexp.Regexp, bool) {
	if v, ok := customRedactRegexCache.Load(cacheKey); ok {
		re, valid := v.(*regexp.Regexp)
		return re, valid && re != nil
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, false
	}
	actual, _ := customRedactRegexCache.LoadOrStore(cacheKey, re)
	loaded, valid := actual.(*regexp.Regexp)
	return loaded, valid && loaded != nil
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
			re, ok := cachedCustomRegexp("re:"+pattern, pattern)
			if !ok {
				continue
			}
			out = re.ReplaceAllLiteralString(out, RedactedPlaceholder)
			continue
		}
		if !containsFoldASCII(out, strings.ToLower(term)) && len(term) > 0 {
			// Still fall back to regex if non-ASCII characters exist.
			if isASCIIString(term) {
				continue
			}
		}
		re, ok := cachedCustomRegexp("lit:"+term, "(?i)"+regexp.QuoteMeta(term))
		if !ok {
			continue
		}
		out = re.ReplaceAllLiteralString(out, RedactedPlaceholder)
	}

	return out
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}
