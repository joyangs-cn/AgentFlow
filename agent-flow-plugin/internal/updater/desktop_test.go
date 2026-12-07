package updater

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.2.13", "0.2.12", 1},
		{"v0.2.13", "0.2.13", 0},
		{"0.2.9", "0.2.10", -1},
		{"0.10.0", "0.2.9", 1},
		{"1.0", "1.0.0", 0},
		{"0.2.13-rc1", "0.2.12", 1},
	}
	for _, tc := range cases {
		if got := CompareVersions(tc.a, tc.b); got != tc.want {
			t.Errorf("CompareVersions(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestDesktopPlatformFor(t *testing.T) {
	if key, file, err := DesktopPlatformFor("darwin", "arm64"); err != nil || key != "macos-dmg" || file != "AgentFlow-macos.dmg" {
		t.Fatalf("darwin/arm64 = (%q, %q, %v)", key, file, err)
	}
	if key, file, err := DesktopPlatformFor("darwin", "amd64"); err != nil || key != "macos-dmg" || file != "AgentFlow-macos.dmg" {
		t.Fatalf("darwin/amd64 = (%q, %q, %v)", key, file, err)
	}
	if key, file, err := DesktopPlatformFor("windows", "amd64"); err != nil || key != "windows-amd64" || file != "AgentFlow-windows-amd64.exe" {
		t.Fatalf("windows/amd64 = (%q, %q, %v)", key, file, err)
	}
	if key, file, err := DesktopPlatformFor("linux", "amd64"); err != nil || key != "linux-amd64" || file != "agent-flow-linux-amd64" {
		t.Fatalf("linux/amd64 = (%q, %q, %v)", key, file, err)
	}
}

func TestCheckAndApplyDesktopUpdate(t *testing.T) {
	oldBytes := []byte("old-linux-binary")
	newBytes := []byte("new-linux-binary-v0.2.14")
	newSHA := sha256Hex(newBytes)
	badSHA := sha256Hex([]byte("different"))

	serveSHA := newSHA
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downloads/manifest.json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(manifestResponse{
				Version: "0.2.14",
				Binaries: map[string]manifestEntry{
					"macos-dmg": {
						Filename: "AgentFlow-macos.dmg",
						Size:     9999999,
						SHA256:   newSHA,
						URL:      "/downloads/AgentFlow-macos.dmg",
					},
					"linux-amd64": {
						Filename: "agent-flow-linux-amd64",
						Size:     int64(len(newBytes)),
						SHA256:   serveSHA,
						URL:      "/downloads/agent-flow-linux-amd64",
					},
				},
			})
		case "/downloads/agent-flow-linux-amd64":
			_, _ = w.Write(newBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. macOS check detects update
	macChk, err := CheckDesktopUpdate(context.Background(), DesktopCheckOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.13",
		GOOS:           "darwin",
		GOARCH:         "arm64",
	})
	if err != nil {
		t.Fatalf("CheckDesktopUpdate macOS failed: %v", err)
	}
	if !macChk.HasUpdate || !macChk.CanAutoInstall || macChk.RemoteVersion != "0.2.14" {
		t.Fatalf("unexpected macOS check: %+v", macChk)
	}

	// Up to date check
	upChk, err := CheckDesktopUpdate(context.Background(), DesktopCheckOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.14",
		GOOS:           "darwin",
		GOARCH:         "arm64",
	})
	if err != nil || upChk.HasUpdate || !upChk.UpToDate {
		t.Fatalf("expected UpToDate for 0.2.14, got %+v err=%v", upChk, err)
	}

	// 2. Apply Linux update with SkipRestart and progress events
	homeDir := t.TempDir()
	targetBin := filepath.Join(t.TempDir(), "agent-flow")
	if err := os.WriteFile(targetBin, oldBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var statuses []string
	res, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.13",
		TargetPath:     targetBin,
		HomeDir:        homeDir,
		GOOS:           "linux",
		GOARCH:         "amd64",
		SkipRestart:    true,
		OnProgress: func(p UpdateProgress) {
			mu.Lock()
			statuses = append(statuses, p.Status)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("ApplyDesktopUpdate failed: %v", err)
	}
	if !res.Updated {
		t.Fatalf("expected Updated=true, got %+v", res)
	}
	gotBin, _ := os.ReadFile(targetBin)
	if string(gotBin) != string(newBytes) {
		t.Fatalf("target binary = %q, want %q", string(gotBin), string(newBytes))
	}
	joinedStatuses := strings.Join(statuses, ",")
	for _, want := range []string{"checking", "downloading", "verifying", "installing", "restarting"} {
		if !strings.Contains(joinedStatuses, want) {
			t.Fatalf("missing progress status %q in %q", want, joinedStatuses)
		}
	}

	// 3. SHA-256 mismatch leaves binary untouched
	serveSHA = badSHA
	_, err = ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.13",
		TargetPath:     targetBin,
		HomeDir:        homeDir,
		GOOS:           "linux",
		GOARCH:         "amd64",
		SkipRestart:    true,
	})
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected sha256 mismatch error, got %v", err)
	}
}
