//go:build windows

package installer

import (
	"strings"
	"syscall"
)

func tryWindowsShortPath(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || !strings.ContainsAny(trimmed, " \t") {
		return path
	}
	longPtr, err := syscall.UTF16PtrFromString(trimmed)
	if err != nil {
		return path
	}
	buf := make([]uint16, 32768)
	n, err := syscall.GetShortPathName(longPtr, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 || int(n) >= len(buf) {
		return path
	}
	short := strings.TrimSpace(syscall.UTF16ToString(buf[:n]))
	if short == "" {
		return path
	}
	return short
}
