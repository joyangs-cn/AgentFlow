package updater

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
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

func TestCheckDesktopUpdateDeltaAndWindowsPatcherMetadata(t *testing.T) {
	v1 := []byte("windows-v0.2.19-binary-payload-with-enough-length-for-ratio-testing-000000000000")
	v2 := []byte("windows-v0.2.20-binary-payload-with-enough-length-for-ratio-testing-111111111111")
	v3 := []byte("windows-v0.2.21-binary-payload-with-enough-length-for-ratio-testing-222222222222")
	patcherBytes := []byte("fake-windows-patcher-exe")

	p1 := makeMockPatch(v1, v2)
	p2 := makeMockPatch(v2, v3)

	// Force ratio test control by setting FullSize artificially large in manifest.
	var fullSize atomic.Int64
	fullSize.Store(10000)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/downloads/manifest.json" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(manifestResponse{
			Version: "0.2.21",
			Binaries: map[string]manifestEntry{
				"windows-amd64": {
					Filename: "AgentFlow-windows-amd64.exe",
					Size:     fullSize.Load(),
					SHA256:   sha256Hex(v3),
					URL:      "/downloads/AgentFlow-windows-amd64.exe",
				},
			},
			Helpers: map[string]manifestEntry{
				"windows-amd64-patcher": {
					Filename: "agent-flow-patch.exe",
					Size:     int64(len(patcherBytes)),
					SHA256:   sha256Hex(patcherBytes),
					URL:      "/downloads/agent-flow-patch.exe",
				},
			},
			Patches: map[string][]ManifestPatchEntry{
				"windows-amd64": {
					{
						FromVersion: "0.2.19",
						ToVersion:   "0.2.20",
						FromSHA256:  sha256Hex(v1),
						ToSHA256:    sha256Hex(v2),
						Filename:    "win-19-20.afpatch",
						Size:        int64(len(p1)),
						SHA256:      sha256Hex(p1),
						URL:         "/downloads/patches/win-19-20.afpatch",
						Format:      "afd1",
					},
					{
						FromVersion: "0.2.20",
						ToVersion:   "0.2.21",
						FromSHA256:  sha256Hex(v2),
						ToSHA256:    sha256Hex(v3),
						Filename:    "win-20-21.afpatch",
						Size:        int64(len(p2)),
						SHA256:      sha256Hex(p2),
						URL:         "/downloads/patches/win-20-21.afpatch",
						Format:      "afd1",
					},
				},
			},
		})
	}))
	defer srv.Close()

	targetExe := filepath.Join(t.TempDir(), "AgentFlow-windows-amd64.exe")
	if err := os.WriteFile(targetExe, v1, 0o755); err != nil {
		t.Fatal(err)
	}

	chk, err := CheckDesktopUpdate(context.Background(), DesktopCheckOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetExe,
		GOOS:           "windows",
		GOARCH:         "amd64",
	})
	if err != nil {
		t.Fatalf("CheckDesktopUpdate failed: %v", err)
	}
	if chk.UpdateMode != "delta" || chk.DeltaHops != 2 || chk.DeltaTotalSize != int64(len(p1)+len(p2)) {
		t.Fatalf("expected 2-hop delta check result, got %+v", chk)
	}
	if chk.PatcherURL != srv.URL+"/downloads/agent-flow-patch.exe" || chk.PatcherSHA256 != sha256Hex(patcherBytes) {
		t.Fatalf("unexpected patcher metadata: %+v", chk)
	}

	// Exceeding 75% ratio falls back to full mode in check result.
	fullSize.Store(100)
	chkFullRatio, err := CheckDesktopUpdate(context.Background(), DesktopCheckOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetExe,
		GOOS:           "windows",
		GOARCH:         "amd64",
	})
	if err != nil || chkFullRatio.UpdateMode != "full" || chkFullRatio.DeltaHops != 0 {
		t.Fatalf("expected full mode when ratio exceeds 75%%, got %+v err=%v", chkFullRatio, err)
	}

	// Unmatched local binary falls back to full mode cleanly.
	fullSize.Store(10000)
	if err := os.WriteFile(targetExe, []byte("unrecognized-local-bytes"), 0o755); err != nil {
		t.Fatal(err)
	}
	chkUnknown, err := CheckDesktopUpdate(context.Background(), DesktopCheckOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetExe,
		GOOS:           "windows",
		GOARCH:         "amd64",
	})
	if err != nil || chkUnknown.UpdateMode != "full" {
		t.Fatalf("expected full mode for unmatched local binary, got %+v err=%v", chkUnknown, err)
	}
}

func TestApplyDesktopUpdateDeltaChainAndFallbacks(t *testing.T) {
	v1 := []byte("linux-v0.2.19-binary")
	v2 := []byte("linux-v0.2.20-binary")
	v3 := []byte("linux-v0.2.21-binary-final")
	p1 := makeMockPatch(v1, v2)
	p2 := makeMockPatch(v2, v3)

	var fullHits atomic.Int32
	var patchHits atomic.Int32
	var corruptPatch atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downloads/manifest.json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(manifestResponse{
				Version: "0.2.21",
				Binaries: map[string]manifestEntry{
					"linux-amd64": {
						Filename: "agent-flow-linux-amd64",
						Size:     10000,
						SHA256:   sha256Hex(v3),
						URL:      "/downloads/agent-flow-linux-amd64",
					},
				},
				Patches: map[string][]ManifestPatchEntry{
					"linux-amd64": {
						{
							FromVersion: "0.2.19",
							ToVersion:   "0.2.20",
							FromSHA256:  sha256Hex(v1),
							ToSHA256:    sha256Hex(v2),
							Filename:    "p1.afpatch",
							Size:        int64(len(p1)),
							SHA256:      sha256Hex(p1),
							URL:         "/downloads/patches/p1.afpatch",
						},
						{
							FromVersion: "0.2.20",
							ToVersion:   "0.2.21",
							FromSHA256:  sha256Hex(v2),
							ToSHA256:    sha256Hex(v3),
							Filename:    "p2.afpatch",
							Size:        int64(len(p2)),
							SHA256:      sha256Hex(p2),
							URL:         "/downloads/patches/p2.afpatch",
						},
					},
				},
			})
		case "/downloads/patches/p1.afpatch":
			patchHits.Add(1)
			if corruptPatch.Load() {
				_, _ = w.Write([]byte("corrupted-patch-bytes"))
				return
			}
			_, _ = w.Write(p1)
		case "/downloads/patches/p2.afpatch":
			patchHits.Add(1)
			_, _ = w.Write(p2)
		case "/downloads/agent-flow-linux-amd64":
			fullHits.Add(1)
			_, _ = w.Write(v3)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	homeDir := t.TempDir()
	targetBin := filepath.Join(t.TempDir(), "agent-flow")

	// 1. Multi-hop delta update succeeds without hitting full binary download endpoint.
	restore := SetDeltaApplier(mockApplyDelta)
	if err := os.WriteFile(targetBin, v1, 0o755); err != nil {
		t.Fatal(err)
	}
	resDelta, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetBin,
		HomeDir:        homeDir,
		GOOS:           "linux",
		GOARCH:         "amd64",
		SkipRestart:    true,
	})
	restore()
	if err != nil {
		t.Fatalf("delta ApplyDesktopUpdate failed: %v", err)
	}
	if !resDelta.Updated || resDelta.Check.UpdateMode != "delta" {
		t.Fatalf("unexpected delta result: %+v", resDelta)
	}
	if fullHits.Load() != 0 || patchHits.Load() != 2 {
		t.Fatalf("expected 0 full downloads and 2 patch downloads, got full=%d patch=%d", fullHits.Load(), patchHits.Load())
	}
	got, _ := os.ReadFile(targetBin)
	if string(got) != string(v3) {
		t.Fatalf("target binary = %q, want %q", string(got), string(v3))
	}

	// 2. Corrupt patch falls back seamlessly to full binary download.
	fullHits.Store(0)
	corruptPatch.Store(true)
	restore2 := SetDeltaApplier(mockApplyDelta)
	if err := os.WriteFile(targetBin, v1, 0o755); err != nil {
		t.Fatal(err)
	}
	var fallbackSeen atomic.Bool
	resFallback, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetBin,
		HomeDir:        homeDir,
		GOOS:           "linux",
		GOARCH:         "amd64",
		SkipRestart:    true,
		OnProgress: func(p UpdateProgress) {
			if strings.Contains(p.Message, "切换") || strings.Contains(p.Message, "switching to full download") {
				fallbackSeen.Store(true)
			}
		},
	})
	restore2()
	if err != nil {
		t.Fatalf("fallback ApplyDesktopUpdate failed: %v", err)
	}
	if !resFallback.Updated || fullHits.Load() != 1 || !fallbackSeen.Load() {
		t.Fatalf("expected clean fallback to full download, updated=%v fullHits=%d fallbackSeen=%v", resFallback.Updated, fullHits.Load(), fallbackSeen.Load())
	}
	got2, _ := os.ReadFile(targetBin)
	if string(got2) != string(v3) {
		t.Fatalf("target binary after fallback = %q, want %q", string(got2), string(v3))
	}

	// 3. Unavailable delta engine also falls back cleanly to full download.
	restoreUnavail := SetDeltaApplier(nil)
	fullHits.Store(0)
	corruptPatch.Store(false)
	if err := os.WriteFile(targetBin, v1, 0o755); err != nil {
		t.Fatal(err)
	}
	resUnavail, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetBin,
		HomeDir:        homeDir,
		GOOS:           "linux",
		GOARCH:         "amd64",
		SkipRestart:    true,
	})
	restoreUnavail()
	if err != nil || !resUnavail.Updated || fullHits.Load() != 1 {
		t.Fatalf("expected unavailable engine fallback to succeed via full download, err=%v res=%+v fullHits=%d", err, resUnavail, fullHits.Load())
	}
}

func TestApplyDesktopUpdateWindowsPatcherHandoffAndFallback(t *testing.T) {
	v1 := []byte("win-old-exe")
	v2 := []byte("win-new-exe-payload")
	p1 := makeMockPatch(v1, v2)

	markerFile := filepath.Join(t.TempDir(), "patcher-args.txt")
	patcherScript := []byte(fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$@\" > %q\n", markerFile))

	var servePatcherOK atomic.Bool
	servePatcherOK.Store(true)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downloads/manifest.json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(manifestResponse{
				Version: "0.2.21",
				Binaries: map[string]manifestEntry{
					"windows-amd64": {
						Filename: "AgentFlow-windows-amd64.exe",
						Size:     10000,
						SHA256:   sha256Hex(v2),
						URL:      "/downloads/AgentFlow-windows-amd64.exe",
					},
				},
				Helpers: map[string]manifestEntry{
					"windows-amd64-patcher": {
						Filename: "agent-flow-patch.exe",
						Size:     int64(len(patcherScript)),
						SHA256:   sha256Hex(patcherScript),
						URL:      "/downloads/agent-flow-patch.exe",
					},
				},
				Patches: map[string][]ManifestPatchEntry{
					"windows-amd64": {
						{
							FromVersion: "0.2.20",
							ToVersion:   "0.2.21",
							FromSHA256:  sha256Hex(v1),
							ToSHA256:    sha256Hex(v2),
							Filename:    "win.afpatch",
							Size:        int64(len(p1)),
							SHA256:      sha256Hex(p1),
							URL:         "/downloads/patches/win.afpatch",
						},
					},
				},
			})
		case "/downloads/patches/win.afpatch":
			_, _ = w.Write(p1)
		case "/downloads/AgentFlow-windows-amd64.exe":
			_, _ = w.Write(v2)
		case "/downloads/agent-flow-patch.exe":
			if !servePatcherOK.Load() {
				http.Error(w, "patcher unavailable", http.StatusNotFound)
				return
			}
			_, _ = w.Write(patcherScript)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	restoreDelta := SetDeltaApplier(mockApplyDelta)
	defer restoreDelta()

	// 1. Real detached patcher script spawn with Restart (SkipRestart: false) + Contract B args verification.
	userHome := t.TempDir()
	homeDir := filepath.Join(userHome, ".model-reporter")
	targetExe := filepath.Join(t.TempDir(), "AgentFlow-windows-amd64.exe")
	if err := os.WriteFile(targetExe, v1, 0o755); err != nil {
		t.Fatal(err)
	}

	res, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.20",
		TargetPath:     targetExe,
		UserHome:       userHome,
		HomeDir:        homeDir,
		GOOS:           "windows",
		GOARCH:         "amd64",
		SkipRestart:    false,
	})
	if err != nil {
		t.Fatalf("Windows patcher handoff failed: %v", err)
	}
	if !res.Updated || !res.Restarting {
		t.Fatalf("expected Updated=true, Restarting=true, got %+v", res)
	}

	// Target exe stays untouched until the detached patcher runs replace.
	untouched, _ := os.ReadFile(targetExe)
	if string(untouched) != string(v1) {
		t.Fatalf("targetExe should not be overwritten directly during patcher handoff")
	}

	// Wait briefly for the detached shell script to flush argv to markerFile.
	var argsRaw []byte
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		data, rErr := os.ReadFile(markerFile)
		if rErr == nil && len(data) > 0 {
			argsRaw = data
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if len(argsRaw) == 0 {
		t.Fatalf("detached patcher script did not record argv in time")
	}
	argv := strings.Split(strings.TrimSpace(string(argsRaw)), "\n")

	assertFlag := func(flag, wantVal string) {
		t.Helper()
		idx := slices.Index(argv, flag)
		if idx < 0 || idx+1 >= len(argv) {
			t.Fatalf("missing flag %q in %v", flag, argv)
		}
		if wantVal != "" && argv[idx+1] != wantVal {
			t.Fatalf("flag %q = %q, want %q (argv=%v)", flag, argv[idx+1], wantVal, argv)
		}
	}
	if len(argv) == 0 || argv[0] != "replace" {
		t.Fatalf("expected replace subcommand, got %v", argv)
	}
	assertFlag("--pid", fmt.Sprintf("%d", os.Getpid()))
	assertFlag("--wait-timeout", "8s")
	assertFlag("--target", targetExe)
	assertFlag("--expected-sha256", sha256Hex(v2))
	assertFlag("--also-sync-gui", "")
	assertFlag("--also-sync-cli", "")
	assertFlag("--relaunch", targetExe)
	assertFlag("--relaunch-args", "--open,--tab,settings")
	assertFlag("--log", filepath.Join(homeDir, "updates", "patcher.log"))

	stagedIdx := slices.Index(argv, "--staged")
	if stagedIdx < 0 || stagedIdx+1 >= len(argv) {
		t.Fatalf("missing --staged in %v", argv)
	}
	stagedPath := argv[stagedIdx+1]
	stagedBytes, err := os.ReadFile(stagedPath)
	if err != nil || string(stagedBytes) != string(v2) {
		t.Fatalf("staged file must remain alive with new bytes: err=%v len=%d", err, len(stagedBytes))
	}

	// 2. SkipRestart=true passes --no-relaunch instead of --relaunch/--relaunch-args.
	var capturedArgs []string
	prevStarter := startWindowsPatcherCmd
	startWindowsPatcherCmd = func(cmd *exec.Cmd) error {
		capturedArgs = append([]string(nil), cmd.Args...)
		return nil
	}
	resSkip, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.20",
		TargetPath:     targetExe,
		UserHome:       userHome,
		HomeDir:        homeDir,
		GOOS:           "windows",
		GOARCH:         "amd64",
		SkipRestart:    true,
	})
	startWindowsPatcherCmd = prevStarter
	if err != nil || !resSkip.Updated || resSkip.Restarting {
		t.Fatalf("unexpected SkipRestart patcher handoff result: %+v err=%v", resSkip, err)
	}
	if !slices.Contains(capturedArgs, "--no-relaunch") || slices.Contains(capturedArgs, "--relaunch") {
		t.Fatalf("expected --no-relaunch without --relaunch, got %v", capturedArgs)
	}

	// 3. Patcher helper download failure falls back cleanly to direct binary install.
	servePatcherOK.Store(false)
	resDirect, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.20",
		TargetPath:     targetExe,
		UserHome:       userHome,
		HomeDir:        homeDir,
		GOOS:           "windows",
		GOARCH:         "amd64",
		SkipRestart:    true,
	})
	if err != nil || !resDirect.Updated {
		t.Fatalf("expected fallback direct install to succeed, err=%v res=%+v", err, resDirect)
	}
	finalTargetBytes, _ := os.ReadFile(targetExe)
	if string(finalTargetBytes) != string(v2) {
		t.Fatalf("targetExe after direct fallback = %q, want %q", string(finalTargetBytes), string(v2))
	}
}
