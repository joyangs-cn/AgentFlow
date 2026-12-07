//go:build !windows

package installer

func tryWindowsShortPath(path string) string {
	return path
}
