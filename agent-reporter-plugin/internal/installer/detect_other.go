//go:build !windows

package installer

import (
	"context"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func detectOSApp(target Target, homeDir string, opts Options) string {
	var searchDirs []string
	switch runtime.GOOS {
	case "darwin":
		searchDirs = []string{"/Applications", "/Applications/Utilities"}
		if homeDir != "" {
			searchDirs = append(searchDirs, filepath.Join(homeDir, "Applications"))
		}
	default:
		searchDirs = []string{"/opt", "/usr/local/bin", "/snap/bin"}
		if homeDir != "" {
			searchDirs = append(searchDirs, filepath.Join(homeDir, ".local", "share", "applications"))
		}
	}

	for _, dir := range searchDirs {
		if found := findAppInDirectory(target, dir); found != "" {
			return found
		}
	}
	return ""
}

func runDeepOSScan(ctx context.Context, homeDir string, targets []Target, opts Options) map[Target]deepScanMatch {
	found := make(map[Target]deepScanMatch)

	if runtime.GOOS == "darwin" {
		scanMacSpotlightApps(ctx, targets, found)
	}

	var roots []string
	if homeDir != "" {
		roots = append(roots, homeDir)
	}
	switch runtime.GOOS {
	case "darwin":
		roots = append(roots, "/Applications", "/opt", "/usr/local")
	default:
		roots = append(roots, "/opt", "/usr/local")
	}
	walkBoundedDeepScan(ctx, roots, 4, targets, found)
	return found
}

func scanMacSpotlightApps(ctx context.Context, targets []Target, found map[Target]deepScanMatch) {
	wanted := make(map[Target]bool, len(targets))
	for _, t := range targets {
		wanted[t] = true
	}
	mdCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	cmd := exec.CommandContext(mdCtx, "mdfind", `kMDItemKind == "Application"`)
	out, err := cmd.Output()
	if err != nil {
		return
	}
	for _, rawLine := range strings.Split(string(out), "\n") {
		p := strings.TrimSpace(rawLine)
		if p == "" || !strings.HasSuffix(strings.ToLower(p), ".app") {
			continue
		}
		if t, ok := matchMacAppName(filepath.Base(p)); ok && wanted[t] && pathExists(p) {
			cur := found[t]
			if cur.AppPath == "" || (t == TargetWorkBuddy && isWorkBuddyIntlAppPath(p) && !isWorkBuddyIntlAppPath(cur.AppPath)) {
				cur.AppPath = p
				found[t] = cur
			}
		}
	}
}
