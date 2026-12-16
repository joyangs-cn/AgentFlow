package tray

import (
	"path/filepath"
	"testing"
)

func TestIsMainWindowTitle(t *testing.T) {
	cases := []struct {
		title string
		want  bool
	}{
		{"AgentFlow Desktop", true},
		{"AgentFlow Desktop - Microsoft Edge", true},
		{"AgentFlow Desktop - Google Chrome", true},
		{"AgentFlow · 会话同步确认", false},
		{"AgentFlow · 会话同步确认 - Microsoft Edge", false},
		{"AgentFlow Desktop (AgentFlow · 会话同步确认)", false},
		{"AgentFlow · Session Sync Consent", false},
		{"AgentFlow · Session Sync Consent - Microsoft Edge", false},
		{"AgentFlow Desktop (AgentFlow · Session Sync Consent)", false},
		{"Google Chrome", false},
		{"", false},
	}
	for _, tc := range cases {
		if got := isMainWindowTitle(tc.title); got != tc.want {
			t.Errorf("isMainWindowTitle(%q) = %v, want %v", tc.title, got, tc.want)
		}
	}
}

func TestDefaultMainWindowBounds(t *testing.T) {
	scenarios := []struct {
		name     string
		workArea WindowRect
		dpi      int32
	}{
		{"1080p_100pct", WindowRect{0, 0, 1920, 1032}, 96},
		{"1080p_125pct", WindowRect{0, 0, 1920, 1032}, 120},
		{"1080p_150pct", WindowRect{0, 0, 1920, 1032}, 144},
		{"1080p_200pct", WindowRect{0, 0, 1920, 1032}, 192},
		{"768p_100pct", WindowRect{0, 0, 1366, 728}, 96},
		{"1440p_150pct", WindowRect{0, 0, 2560, 1392}, 144},
	}

	for _, sc := range scenarios {
		t.Run(sc.name, func(t *testing.T) {
			b := defaultMainWindowBounds(sc.workArea, sc.dpi, 0, 0)
			if b.Width <= b.Height {
				t.Fatalf("expected landscape bounds, got %dx%d", b.Width, b.Height)
			}
			waW := int(sc.workArea.Right - sc.workArea.Left)
			waH := int(sc.workArea.Bottom - sc.workArea.Top)
			if b.Width > waW || b.Height > waH {
				t.Fatalf("bounds %dx%d exceed work area %dx%d", b.Width, b.Height, waW, waH)
			}
			if b.X < int(sc.workArea.Left) || b.Y < int(sc.workArea.Top) ||
				b.X+b.Width > int(sc.workArea.Right) || b.Y+b.Height > int(sc.workArea.Bottom) {
				t.Fatalf("bounds %+v outside work area %+v", b, sc.workArea)
			}
		})
	}
}

func TestSanitizeSavedWindowBounds(t *testing.T) {
	wa := WindowRect{Left: 0, Top: 0, Right: 1920, Bottom: 1032}

	// Valid saved rect is preserved.
	valid := WindowBounds{X: 140, Y: 90, Width: 1200, Height: 800, Maximized: false}
	got, ok := sanitizeSavedWindowBounds(valid, wa, 96)
	if !ok || got != valid {
		t.Fatalf("expected valid bounds preserved, got %+v ok=%v", got, ok)
	}

	// Off-screen monitor coordinates are clamped back into current work area.
	offScreen := WindowBounds{X: 2800, Y: -300, Width: 1100, Height: 750, Maximized: true}
	got, ok = sanitizeSavedWindowBounds(offScreen, wa, 96)
	if !ok {
		t.Fatalf("expected off-screen bounds to be clamped, not rejected")
	}
	if got.X+got.Width > int(wa.Right) || got.Y < int(wa.Top) || !got.Maximized {
		t.Fatalf("unexpected clamped bounds: %+v", got)
	}

	// Oversized rect clamps down to work area.
	oversized := WindowBounds{X: 0, Y: 0, Width: 3000, Height: 2000}
	got, ok = sanitizeSavedWindowBounds(oversized, wa, 96)
	if !ok || got.Width != 1920 || got.Height != 1032 {
		t.Fatalf("expected oversized bounds clamped to work area, got %+v ok=%v", got, ok)
	}

	// Tiny or consent-sized bounds are rejected.
	for _, tiny := range []WindowBounds{
		{X: 100, Y: 100, Width: 380, Height: 244},
		{X: 100, Y: 100, Width: 400, Height: 700},
		{X: 100, Y: 100, Width: 900, Height: 200},
	} {
		if _, ok := sanitizeSavedWindowBounds(tiny, wa, 96); ok {
			t.Fatalf("expected tiny bounds %+v to be rejected", tiny)
		}
	}
}

func TestWindowBoundsPersistenceRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "window_state.json")
	want := WindowBounds{X: 210, Y: 120, Width: 1180, Height: 790, Maximized: true}

	if err := saveWindowBounds(path, want); err != nil {
		t.Fatalf("saveWindowBounds failed: %v", err)
	}
	got, ok := loadWindowBounds(path)
	if !ok {
		t.Fatalf("loadWindowBounds returned ok=false")
	}
	if got != want {
		t.Fatalf("round-trip mismatch: got %+v, want %+v", got, want)
	}
}
