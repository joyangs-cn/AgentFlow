//go:build !darwin && !windows

package autostart

import (
	"errors"
	"os"
	"path/filepath"
)

func isEnabled(userHome string) bool {
	info, err := os.Stat(DesktopEntryPath(userHome))
	return err == nil && !info.IsDir()
}

func setEnabled(userHome, launchCommand string, args []string, enable bool) error {
	desktopPath := DesktopEntryPath(userHome)
	if !enable {
		err := os.Remove(desktopPath)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}

	content, err := RenderDesktopEntry(launchCommand, args)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(desktopPath), 0o755); err != nil {
		return err
	}
	tmpPath := desktopPath + ".tmp"
	if err := os.WriteFile(tmpPath, []byte(content), 0o644); err != nil {
		return err
	}
	return os.Rename(tmpPath, desktopPath)
}
