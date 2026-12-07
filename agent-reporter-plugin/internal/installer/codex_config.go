package installer

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ensureCodexHooksFeatureEnabled ensures [features] has codex_hooks = true (or hooks = true)
// in ~/.codex/config.toml so Windows/desktop Codex builds execute hooks.json entries.
func ensureCodexHooksFeatureEnabled(configTomlPath string, dryRun bool) (bool, error) {
	if strings.TrimSpace(configTomlPath) == "" {
		return false, nil
	}

	raw, err := os.ReadFile(configTomlPath)
	existed := true
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return false, fmt.Errorf("read %s: %w", configTomlPath, err)
		}
		existed = false
		raw = nil
	}

	hadCRLF := bytes.Contains(raw, []byte("\r\n"))
	newline := "\n"
	if hadCRLF {
		newline = "\r\n"
	}

	if !existed || len(bytes.TrimSpace(raw)) == 0 {
		if dryRun {
			return true, nil
		}
		if err := os.MkdirAll(filepath.Dir(configTomlPath), 0o755); err != nil {
			return false, err
		}
		content := "[features]" + newline + "codex_hooks = true" + newline
		return true, os.WriteFile(configTomlPath, []byte(content), 0o644)
	}

	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	normalized := strings.ReplaceAll(string(trimmed), "\r\n", "\n")
	lines := strings.Split(normalized, "\n")

	featuresIdx := -1
	featuresEnd := len(lines)
	for i, line := range lines {
		t := stripTomlComment(line)
		if strings.HasPrefix(t, "[") && strings.HasSuffix(t, "]") && !strings.HasPrefix(t, "[[") {
			sec := strings.TrimSpace(t[1 : len(t)-1])
			if featuresIdx >= 0 {
				featuresEnd = i
				break
			}
			if sec == "features" {
				featuresIdx = i
			}
		}
	}

	changed := false
	if featuresIdx >= 0 {
		alreadyEnabled := false
		codexHooksLine := -1
		hooksLine := -1
		for i := featuresIdx + 1; i < featuresEnd; i++ {
			k, v, ok := parseTomlKeyBool(lines[i])
			if !ok {
				continue
			}
			if k == "codex_hooks" {
				codexHooksLine = i
				if v {
					alreadyEnabled = true
					break
				}
			} else if k == "hooks" {
				hooksLine = i
				if v {
					alreadyEnabled = true
					break
				}
			}
		}
		if alreadyEnabled {
			return false, nil
		}
		if codexHooksLine >= 0 {
			lines[codexHooksLine] = "codex_hooks = true"
			changed = true
		} else if hooksLine >= 0 {
			lines[hooksLine] = "hooks = true"
			changed = true
		} else {
			updated := make([]string, 0, len(lines)+1)
			updated = append(updated, lines[:featuresIdx+1]...)
			updated = append(updated, "codex_hooks = true")
			updated = append(updated, lines[featuresIdx+1:]...)
			lines = updated
			changed = true
		}
	} else {
		if len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
			lines = lines[:len(lines)-1]
		}
		if len(lines) > 0 {
			lines = append(lines, "")
		}
		lines = append(lines, "[features]", "codex_hooks = true", "")
		changed = true
	}

	if !changed || dryRun {
		return changed, nil
	}

	outStr := strings.Join(lines, newline)
	if !strings.HasSuffix(outStr, newline) {
		outStr += newline
	}
	perm := os.FileMode(0o644)
	if info, statErr := os.Stat(configTomlPath); statErr == nil {
		perm = info.Mode().Perm()
	}
	_ = os.WriteFile(configTomlPath+".bak", raw, perm)
	return true, os.WriteFile(configTomlPath, []byte(outStr), perm)
}

func stripTomlComment(line string) string {
	if idx := strings.IndexByte(line, '#'); idx >= 0 {
		line = line[:idx]
	}
	return strings.TrimSpace(line)
}

func parseTomlKeyBool(line string) (key string, val bool, ok bool) {
	t := stripTomlComment(line)
	if t == "" {
		return "", false, false
	}
	k, v, found := strings.Cut(t, "=")
	if !found {
		return "", false, false
	}
	key = strings.TrimSpace(k)
	vs := strings.ToLower(strings.TrimSpace(v))
	switch vs {
	case "true":
		return key, true, true
	case "false":
		return key, false, true
	default:
		return key, false, false
	}
}
