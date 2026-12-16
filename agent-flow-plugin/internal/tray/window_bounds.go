package tray

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const (
	mainWindowTitlePrefix = "AgentFlow Desktop"
	consentWindowTitleZH  = "AgentFlow · 会话同步确认"
	consentWindowTitleEN  = "AgentFlow · Session Sync Consent"

	defaultMainLogicalWidth  = 1120
	defaultMainLogicalHeight = 760
	minMainLogicalWidth      = 560
	minMainLogicalHeight     = 420
)

// WindowRect matches the Win32 RECT structure in screen coordinates.
type WindowRect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

// WindowBounds describes the persisted outer frame of the desktop Control Center window.
type WindowBounds struct {
	X         int  `json:"x"`
	Y         int  `json:"y"`
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	Maximized bool `json:"maximized,omitempty"`
}

func isConsentWindowTitle(title string) bool {
	return strings.Contains(title, consentWindowTitleZH) ||
		strings.Contains(title, consentWindowTitleEN)
}

func isMainWindowTitle(title string) bool {
	return strings.Contains(title, mainWindowTitlePrefix) &&
		!isConsentWindowTitle(title)
}

func clampDPI(dpi int32) int32 {
	if dpi < 96 || dpi > 480 {
		return 96
	}
	return dpi
}

func defaultMainWindowBounds(workArea WindowRect, dpi int32, logicalW, logicalH int) WindowBounds {
	dpi = clampDPI(dpi)
	if logicalW <= 0 {
		logicalW = defaultMainLogicalWidth
	}
	if logicalH <= 0 {
		logicalH = defaultMainLogicalHeight
	}

	w := int(int64(logicalW) * int64(dpi) / 96)
	h := int(int64(logicalH) * int64(dpi) / 96)

	waW := int(workArea.Right - workArea.Left)
	waH := int(workArea.Bottom - workArea.Top)
	if waW <= 0 || waH <= 0 {
		return WindowBounds{X: 80, Y: 80, Width: w, Height: h}
	}

	margin := int(24 * dpi / 96)
	maxW := waW - margin*2
	if maxW <= 0 || maxW < waW/2 {
		maxW = waW
	}
	maxH := waH - margin*2
	if maxH <= 0 || maxH < waH/2 {
		maxH = waH
	}

	if w > maxW {
		w = maxW
	}
	if h > maxH {
		h = maxH
	}
	if w < 1 {
		w = 1
	}
	if h < 1 {
		h = 1
	}

	// Keep initial default windows landscape on landscape monitors.
	if waW > waH && logicalW >= logicalH && w <= h {
		targetH := w * 3 / 4
		if targetH > maxH {
			targetH = maxH
		}
		if targetH < 1 {
			targetH = 1
		}
		h = targetH
	}

	x := int(workArea.Left) + (waW-w)/2
	y := int(workArea.Top) + (waH-h)/2
	return WindowBounds{
		X:      x,
		Y:      y,
		Width:  w,
		Height: h,
	}
}

func sanitizeSavedWindowBounds(saved WindowBounds, workArea WindowRect, dpi int32) (WindowBounds, bool) {
	dpi = clampDPI(dpi)
	minW := int(minMainLogicalWidth) * int(dpi) / 96
	minH := int(minMainLogicalHeight) * int(dpi) / 96

	waW := int(workArea.Right - workArea.Left)
	waH := int(workArea.Bottom - workArea.Top)
	if waW <= 0 || waH <= 0 {
		if saved.Width < minW || saved.Height < minH {
			return WindowBounds{}, false
		}
		return saved, true
	}

	if minW > waW {
		minW = waW
	}
	if minH > waH {
		minH = waH
	}
	if saved.Width < minW || saved.Height < minH {
		return WindowBounds{}, false
	}

	w := saved.Width
	if w > waW {
		w = waW
	}
	h := saved.Height
	if h > waH {
		h = waH
	}

	x := saved.X
	if x < int(workArea.Left) {
		x = int(workArea.Left)
	}
	if maxX := int(workArea.Right) - w; x > maxX {
		x = maxX
	}

	y := saved.Y
	if y < int(workArea.Top) {
		y = int(workArea.Top)
	}
	if maxY := int(workArea.Bottom) - h; y > maxY {
		y = maxY
	}

	return WindowBounds{
		X:         x,
		Y:         y,
		Width:     w,
		Height:    h,
		Maximized: saved.Maximized,
	}, true
}

func windowStatePath() string {
	base := strings.TrimSpace(os.Getenv("MODEL_REPORTER_HOME"))
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return ""
		}
		base = filepath.Join(home, ".model-reporter")
	}
	return filepath.Join(base, "window_state.json")
}

func loadWindowBounds(path string) (WindowBounds, bool) {
	if strings.TrimSpace(path) == "" {
		return WindowBounds{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return WindowBounds{}, false
	}
	var b WindowBounds
	if err := json.Unmarshal(raw, &b); err != nil {
		return WindowBounds{}, false
	}
	if b.Width <= 0 || b.Height <= 0 {
		return WindowBounds{}, false
	}
	return b, true
}

func saveWindowBounds(path string, b WindowBounds) error {
	if strings.TrimSpace(path) == "" {
		return errors.New("window state path is empty")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(b, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(dir, ".window_state_*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
