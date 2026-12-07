//go:build darwin

package autostart

import (
	"errors"
	"os"
	"path/filepath"
)

func isEnabled(userHome string) bool {
	info, err := os.Stat(LaunchAgentPath(userHome))
	return err == nil && !info.IsDir()
}

func setEnabled(userHome, launchCommand string, args []string, enable bool) error {
	plistPath := LaunchAgentPath(userHome)
	if !enable {
		err := os.Remove(plistPath)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}

	content, err := RenderLaunchAgentPlist(launchCommand, args)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
		return err
	}
	tmpPath := plistPath + ".tmp"
	if err := os.WriteFile(tmpPath, []byte(content), 0o644); err != nil {
		return err
	}
	return os.Rename(tmpPath, plistPath)
}
