package updater

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/delta"
)

func TestChainE2EHelperProcess(t *testing.T) {
	if os.Getenv("AGENT_FLOW_UPDATER_E2E_HELPER") != "sleep" {
		return
	}
	ms, err := strconv.Atoi(os.Getenv("AGENT_FLOW_UPDATER_E2E_SLEEP_MS"))
	if err != nil || ms <= 0 {
		ms = 300
	}
	time.Sleep(time.Duration(ms) * time.Millisecond)
	os.Exit(0)
}

func makeRealisticPayload(seed int64, size int) []byte {
	rng := rand.New(rand.NewSource(seed))
	buf := make([]byte, size)
	rng.Read(buf)
	return buf
}

func cloneWithSmallEdits(base []byte, seed int64, overwriteOffset int, insertOffset int, insertLen int, appendLen int) []byte {
	rng := rand.New(rand.NewSource(seed))
	out := make([]byte, 0, len(base)+insertLen+appendLen)
	if insertOffset > 0 && insertOffset < len(base) {
		out = append(out, base[:insertOffset]...)
		ins := make([]byte, insertLen)
		rng.Read(ins)
		out = append(out, ins...)
		out = append(out, base[insertOffset:]...)
	} else {
		out = append(out, base...)
	}
	if overwriteOffset >= 0 && overwriteOffset+128 <= len(out) {
		patch := make([]byte, 128)
		rng.Read(patch)
		copy(out[overwriteOffset:overwriteOffset+128], patch)
	}
	if appendLen > 0 {
		tail := make([]byte, appendLen)
		rng.Read(tail)
		out = append(out, tail...)
	}
	return out
}

func findModuleRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not locate go.mod from %s", dir)
		}
		dir = parent
	}
}

func TestChainE2EMultiHopRealDeltaUpdate(t *testing.T) {
	const baseSize = 600 * 1024 // >= 512 KiB realistic payload
	v1 := makeRealisticPayload(202601, baseSize)
	v2 := cloneWithSmallEdits(v1, 202602, 120*1024, 310*1024, 1024, 0)
	v3 := cloneWithSmallEdits(v2, 202603, 450*1024, 180*1024, 512, 256)

	p12, err := delta.Diff(v1, v2)
	if err != nil {
		t.Fatalf("delta.Diff(v1, v2) failed: %v", err)
	}
	p23, err := delta.Diff(v2, v3)
	if err != nil {
		t.Fatalf("delta.Diff(v2, v3) failed: %v", err)
	}
	if totalPatch := int64(len(p12) + len(p23)); totalPatch >= int64(len(v3)*3/4) {
		t.Fatalf("expected small real delta patches (<75%%), got p12=%d p23=%d full=%d", len(p12), len(p23), len(v3))
	}

	v1SHA := sha256Hex(v1)
	v2SHA := sha256Hex(v2)
	v3SHA := sha256Hex(v3)
	p12SHA := sha256Hex(p12)
	p23SHA := sha256Hex(p23)

	var fullHits atomic.Int32
	var patch1Hits atomic.Int32
	var patch2Hits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downloads/manifest.json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(manifestResponse{
				Version: "0.2.21",
				Binaries: map[string]manifestEntry{
					"linux-amd64": {
						Filename: "agent-flow-linux-amd64",
						Size:     int64(len(v3)),
						SHA256:   v3SHA,
						URL:      "/downloads/agent-flow-linux-amd64",
					},
				},
				Patches: map[string][]ManifestPatchEntry{
					"linux-amd64": {
						{
							FromVersion: "0.2.19",
							ToVersion:   "0.2.20",
							FromSHA256:  v1SHA,
							ToSHA256:    v2SHA,
							Filename:    "linux-amd64-0.2.19-to-0.2.20.afpatch",
							Size:        int64(len(p12)),
							SHA256:      p12SHA,
							URL:         "/downloads/patches/linux-amd64-0.2.19-to-0.2.20.afpatch",
							Format:      "afd1",
						},
						{
							FromVersion: "0.2.20",
							ToVersion:   "0.2.21",
							FromSHA256:  v2SHA,
							ToSHA256:    v3SHA,
							Filename:    "linux-amd64-0.2.20-to-0.2.21.afpatch",
							Size:        int64(len(p23)),
							SHA256:      p23SHA,
							URL:         "/downloads/patches/linux-amd64-0.2.20-to-0.2.21.afpatch",
							Format:      "afd1",
						},
					},
				},
			})
		case "/downloads/patches/linux-amd64-0.2.19-to-0.2.20.afpatch":
			patch1Hits.Add(1)
			_, _ = w.Write(p12)
		case "/downloads/patches/linux-amd64-0.2.20-to-0.2.21.afpatch":
			patch2Hits.Add(1)
			_, _ = w.Write(p23)
		case "/downloads/agent-flow-linux-amd64":
			fullHits.Add(1)
			_, _ = w.Write(v3)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	homeDir := t.TempDir()
	targetDir := t.TempDir()
	targetBin := filepath.Join(targetDir, "agent-flow")
	if err := os.WriteFile(targetBin, v1, 0o755); err != nil {
		t.Fatal(err)
	}

	chk, err := CheckDesktopUpdate(context.Background(), DesktopCheckOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetBin,
		GOOS:           "linux",
		GOARCH:         "amd64",
	})
	if err != nil {
		t.Fatalf("CheckDesktopUpdate failed: %v", err)
	}
	if !chk.HasUpdate || chk.UpdateMode != "delta" || chk.DeltaHops != 2 {
		t.Fatalf("expected UpdateMode=delta with DeltaHops=2, got %+v", chk)
	}
	if chk.DeltaTotalSize != int64(len(p12)+len(p23)) || chk.RemoteSHA256 != v3SHA {
		t.Fatalf("unexpected delta check metadata: %+v", chk)
	}

	var mu sync.Mutex
	var progress []UpdateProgress
	res, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetBin,
		HomeDir:        homeDir,
		GOOS:           "linux",
		GOARCH:         "amd64",
		SkipRestart:    true,
		OnProgress: func(p UpdateProgress) {
			mu.Lock()
			progress = append(progress, p)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("ApplyDesktopUpdate failed: %v", err)
	}
	if !res.Updated || res.Check.UpdateMode != "delta" || res.Check.DeltaHops != 2 {
		t.Fatalf("unexpected ApplyDesktopUpdate result: %+v", res)
	}
	if fullHits.Load() != 0 || patch1Hits.Load() != 1 || patch2Hits.Load() != 1 {
		t.Fatalf("expected 0 full downloads and 1+1 patch downloads, got full=%d p1=%d p2=%d",
			fullHits.Load(), patch1Hits.Load(), patch2Hits.Load())
	}

	reconstructed, err := os.ReadFile(targetBin)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(reconstructed, v3) {
		t.Fatalf("reconstructed v3 bytes mismatch (got %d bytes, want %d bytes)", len(reconstructed), len(v3))
	}
	if gotSHA := sha256Hex(reconstructed); gotSHA != v3SHA {
		t.Fatalf("reconstructed v3 sha256=%s, want %s", gotSHA, v3SHA)
	}

	for _, p := range progress {
		if strings.Contains(p.Message, "切换完整下载") {
			t.Fatalf("unexpected fallback progress message during healthy delta update: %+v", p)
		}
	}
}

func TestChainE2ESizeThresholdFallback(t *testing.T) {
	const size = 512 * 1024
	v1 := makeRealisticPayload(301, size)
	// Replace ~45% of v1 in v2 and another ~45% in v3 with fresh random bytes so
	// total real AFD1 patch size exceeds 75% of full v3 binary size.
	v2 := append([]byte(nil), v1...)
	copy(v2[:230*1024], makeRealisticPayload(302, 230*1024))
	v3 := append([]byte(nil), v2...)
	copy(v3[230*1024:460*1024], makeRealisticPayload(303, 230*1024))

	p12, err := delta.Diff(v1, v2)
	if err != nil {
		t.Fatalf("delta.Diff(v1, v2) failed: %v", err)
	}
	p23, err := delta.Diff(v2, v3)
	if err != nil {
		t.Fatalf("delta.Diff(v2, v3) failed: %v", err)
	}
	totalPatch := int64(len(p12) + len(p23))
	if totalPatch <= int64(float64(len(v3))*0.75) {
		t.Fatalf("test fixture did not exceed 75%% threshold: patch=%d full=%d", totalPatch, len(v3))
	}

	var fullHits atomic.Int32
	var patchHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downloads/manifest.json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(manifestResponse{
				Version: "0.2.21",
				Binaries: map[string]manifestEntry{
					"linux-amd64": {
						Filename: "agent-flow-linux-amd64",
						Size:     int64(len(v3)),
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
							Filename:    "p12.afpatch",
							Size:        int64(len(p12)),
							SHA256:      sha256Hex(p12),
							URL:         "/downloads/patches/p12.afpatch",
							Format:      "afd1",
						},
						{
							FromVersion: "0.2.20",
							ToVersion:   "0.2.21",
							FromSHA256:  sha256Hex(v2),
							ToSHA256:    sha256Hex(v3),
							Filename:    "p23.afpatch",
							Size:        int64(len(p23)),
							SHA256:      sha256Hex(p23),
							URL:         "/downloads/patches/p23.afpatch",
							Format:      "afd1",
						},
					},
				},
			})
		case "/downloads/patches/p12.afpatch", "/downloads/patches/p23.afpatch":
			patchHits.Add(1)
			http.NotFound(w, r)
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
	if err := os.WriteFile(targetBin, v1, 0o755); err != nil {
		t.Fatal(err)
	}

	chk, err := CheckDesktopUpdate(context.Background(), DesktopCheckOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetBin,
		GOOS:           "linux",
		GOARCH:         "amd64",
	})
	if err != nil {
		t.Fatalf("CheckDesktopUpdate failed: %v", err)
	}
	if chk.UpdateMode != "full" || chk.DeltaHops != 0 {
		t.Fatalf("expected UpdateMode=full when patch size >75%%, got %+v", chk)
	}

	res, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
		ServerURL:      srv.URL,
		CurrentVersion: "0.2.19",
		TargetPath:     targetBin,
		HomeDir:        homeDir,
		GOOS:           "linux",
		GOARCH:         "amd64",
		SkipRestart:    true,
	})
	if err != nil {
		t.Fatalf("ApplyDesktopUpdate failed: %v", err)
	}
	if !res.Updated || res.Check.UpdateMode != "full" {
		t.Fatalf("unexpected ApplyDesktopUpdate result: %+v", res)
	}
	if patchHits.Load() != 0 || fullHits.Load() != 1 {
		t.Fatalf("expected 0 patch hits and 1 full download, got patch=%d full=%d", patchHits.Load(), fullHits.Load())
	}

	got, err := os.ReadFile(targetBin)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, v3) || sha256Hex(got) != sha256Hex(v3) {
		t.Fatalf("target binary mismatch after full fallback")
	}
}

func TestChainE2ECorruptPatchFallback(t *testing.T) {
	const baseSize = 512 * 1024
	v1 := makeRealisticPayload(401, baseSize)
	v2 := cloneWithSmallEdits(v1, 402, 64*1024, 256*1024, 1024, 0)
	v3 := cloneWithSmallEdits(v2, 403, 384*1024, 128*1024, 512, 128)

	p12, err := delta.Diff(v1, v2)
	if err != nil {
		t.Fatalf("delta.Diff(v1, v2) failed: %v", err)
	}
	p23, err := delta.Diff(v2, v3)
	if err != nil {
		t.Fatalf("delta.Diff(v2, v3) failed: %v", err)
	}

	corruptP23 := append([]byte(nil), p23...)
	corruptIdx := delta.HeaderSize + 2
	if corruptIdx >= len(corruptP23) {
		corruptIdx = len(corruptP23) - 1
	}
	corruptP23[corruptIdx] ^= 0xFF

	cases := []struct {
		name           string
		manifestP23    []byte
		manifestP23SHA string
		servedP23      []byte
	}{
		{
			// Forces real delta.Apply to reject the corrupted AFD1 stream even when manifest SHA matches.
			name:           "corrupt_afd1_payload_caught_by_delta_apply",
			manifestP23:    corruptP23,
			manifestP23SHA: sha256Hex(corruptP23),
			servedP23:      corruptP23,
		},
		{
			// Simulates in-transit corruption caught by hop SHA-256 verification.
			name:           "corrupt_in_transit_caught_by_hop_sha256",
			manifestP23:    p23,
			manifestP23SHA: sha256Hex(p23),
			servedP23:      corruptP23,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var fullHits atomic.Int32
			var patch1Hits atomic.Int32
			var patch2Hits atomic.Int32

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/downloads/manifest.json":
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(manifestResponse{
						Version: "0.2.21",
						Binaries: map[string]manifestEntry{
							"linux-amd64": {
								Filename: "agent-flow-linux-amd64",
								Size:     int64(len(v3)),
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
									Filename:    "p12.afpatch",
									Size:        int64(len(p12)),
									SHA256:      sha256Hex(p12),
									URL:         "/downloads/patches/p12.afpatch",
									Format:      "afd1",
								},
								{
									FromVersion: "0.2.20",
									ToVersion:   "0.2.21",
									FromSHA256:  sha256Hex(v2),
									ToSHA256:    sha256Hex(v3),
									Filename:    "p23.afpatch",
									Size:        int64(len(tc.manifestP23)),
									SHA256:      tc.manifestP23SHA,
									URL:         "/downloads/patches/p23.afpatch",
									Format:      "afd1",
								},
							},
						},
					})
				case "/downloads/patches/p12.afpatch":
					patch1Hits.Add(1)
					_, _ = w.Write(p12)
				case "/downloads/patches/p23.afpatch":
					patch2Hits.Add(1)
					_, _ = w.Write(tc.servedP23)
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
			if err := os.WriteFile(targetBin, v1, 0o755); err != nil {
				t.Fatal(err)
			}

			var fallbackSaw atomic.Bool
			res, err := ApplyDesktopUpdate(context.Background(), DesktopApplyOptions{
				ServerURL:      srv.URL,
				CurrentVersion: "0.2.19",
				TargetPath:     targetBin,
				HomeDir:        homeDir,
				GOOS:           "linux",
				GOARCH:         "amd64",
				SkipRestart:    true,
				OnProgress: func(p UpdateProgress) {
					if strings.Contains(p.Message, "切换完整下载") || strings.Contains(p.Message, "switching to full download") {
						fallbackSaw.Store(true)
					}
				},
			})
			if err != nil {
				t.Fatalf("ApplyDesktopUpdate failed on corrupt patch fallback: %v", err)
			}
			if !res.Updated || res.Check.UpdateMode != "delta" || !fallbackSaw.Load() {
				t.Fatalf("expected delta->full fallback, res=%+v fallbackSaw=%v", res, fallbackSaw.Load())
			}
			if patch1Hits.Load() != 1 || patch2Hits.Load() != 1 || fullHits.Load() != 1 {
				t.Fatalf("expected p1=1 p2=1 full=1, got p1=%d p2=%d full=%d",
					patch1Hits.Load(), patch2Hits.Load(), fullHits.Load())
			}

			got, err := os.ReadFile(targetBin)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, v3) || sha256Hex(got) != sha256Hex(v3) {
				t.Fatalf("target binary mismatch after corrupt-patch fallback")
			}
		})
	}
}

func TestAgentFlowPatchBinaryE2E(t *testing.T) {
	moduleRoot := findModuleRoot(t)
	buildDir := t.TempDir()
	patcherName := "agent-flow-patch"
	if runtime.GOOS == "windows" {
		patcherName += ".exe"
	}
	patcherBin := filepath.Join(buildDir, patcherName)

	buildCmd := exec.Command("go", "build", "-o", patcherBin, "./cmd/agent-flow-patch")
	buildCmd.Dir = moduleRoot
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build ./cmd/agent-flow-patch failed: %v\n%s", err, string(out))
	}

	spawnSleepChild := func(t *testing.T, sleepMS int) (*exec.Cmd, <-chan error) {
		t.Helper()
		cmd := exec.Command(os.Args[0], "-test.run=^TestChainE2EHelperProcess$")
		cmd.Env = append(os.Environ(),
			"AGENT_FLOW_UPDATER_E2E_HELPER=sleep",
			fmt.Sprintf("AGENT_FLOW_UPDATER_E2E_SLEEP_MS=%d", sleepMS),
		)
		if err := cmd.Start(); err != nil {
			t.Fatalf("start helper child process: %v", err)
		}
		waitCh := make(chan error, 1)
		go func() {
			waitCh <- cmd.Wait()
		}()
		t.Cleanup(func() {
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
		})
		return cmd, waitCh
	}

	t.Run("waits_for_exiting_child_and_replaces_target", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "AgentFlow")
		staged := filepath.Join(dir, "AgentFlow.staged")
		logPath := filepath.Join(dir, "logs", "patcher.log")

		oldBytes := makeRealisticPayload(501, 64*1024)
		newBytes := makeRealisticPayload(502, 64*1024)
		if err := os.WriteFile(target, oldBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(staged, newBytes, 0o755); err != nil {
			t.Fatal(err)
		}

		child, waitCh := spawnSleepChild(t, 450)
		start := time.Now()
		cmd := exec.Command(patcherBin,
			"replace",
			"--pid", strconv.Itoa(child.Process.Pid),
			"--wait-timeout", "3s",
			"--target", target,
			"--staged", staged,
			"--expected-sha256", sha256Hex(newBytes),
			"--no-relaunch",
			"--log", logPath,
		)
		out, err := cmd.CombinedOutput()
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("agent-flow-patch replace failed: %v\noutput:\n%s", err, string(out))
		}
		if elapsed < 350*time.Millisecond {
			t.Fatalf("patcher returned too fast (%s); expected it to wait for child PID %d", elapsed, child.Process.Pid)
		}

		select {
		case waitErr := <-waitCh:
			if waitErr != nil {
				t.Fatalf("expected child process to exit cleanly, got: %v", waitErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for child Wait()")
		}

		got, err := os.ReadFile(target)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, newBytes) || sha256Hex(got) != sha256Hex(newBytes) {
			t.Fatalf("replaced target mismatch")
		}
		if _, err := os.Stat(staged); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected staged file removed after replace, stat err=%v", err)
		}
		logBytes, err := os.ReadFile(logPath)
		if err != nil || !strings.Contains(string(logBytes), "replace completed successfully") {
			t.Fatalf("expected completion message in log %s, got %q (err=%v)", logPath, string(logBytes), err)
		}
	})

	t.Run("terminates_stuck_child_after_wait_timeout_and_replaces_target", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "AgentFlow")
		staged := filepath.Join(dir, "AgentFlow.staged")
		logPath := filepath.Join(dir, "logs", "patcher.log")

		oldBytes := makeRealisticPayload(503, 64*1024)
		newBytes := makeRealisticPayload(504, 64*1024)
		if err := os.WriteFile(target, oldBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(staged, newBytes, 0o755); err != nil {
			t.Fatal(err)
		}

		child, waitCh := spawnSleepChild(t, 30000)
		start := time.Now()
		cmd := exec.Command(patcherBin,
			"replace",
			"--pid", strconv.Itoa(child.Process.Pid),
			"--wait-timeout", "3s",
			"--target", target,
			"--staged", staged,
			"--expected-sha256", sha256Hex(newBytes),
			"--no-relaunch",
			"--log", logPath,
		)
		out, err := cmd.CombinedOutput()
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("agent-flow-patch replace failed on stuck child: %v\noutput:\n%s", err, string(out))
		}
		if elapsed < 2500*time.Millisecond {
			t.Fatalf("patcher killed child too early (%s); expected ~3s wait timeout", elapsed)
		}

		select {
		case waitErr := <-waitCh:
			if waitErr == nil {
				t.Fatalf("expected forced termination error on long-sleeping child")
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for killed child process to exit")
		}

		got, err := os.ReadFile(target)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, newBytes) || sha256Hex(got) != sha256Hex(newBytes) {
			t.Fatalf("replaced target mismatch after forced child termination")
		}
		logBytes, err := os.ReadFile(logPath)
		if err != nil || !strings.Contains(string(logBytes), "did not exit within 3s") {
			t.Fatalf("expected timeout termination log entry, got %q (err=%v)", string(logBytes), err)
		}
	})

	t.Run("sha256_mismatch_rollback_preserves_original_target", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "AgentFlow")
		staged := filepath.Join(dir, "AgentFlow.staged")
		logPath := filepath.Join(dir, "logs", "patcher.log")

		origBytes := makeRealisticPayload(505, 64*1024)
		badStagedBytes := makeRealisticPayload(506, 64*1024)
		wrongExpectedSHA := strings.Repeat("f", 64)

		if err := os.WriteFile(target, origBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(staged, badStagedBytes, 0o755); err != nil {
			t.Fatal(err)
		}

		cmd := exec.Command(patcherBin,
			"replace",
			"--target", target,
			"--staged", staged,
			"--expected-sha256", wrongExpectedSHA,
			"--no-relaunch",
			"--log", logPath,
		)
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("expected sha256 mismatch failure, succeeded instead:\n%s", string(out))
		}
		if !strings.Contains(string(out), "sha256 mismatch") {
			t.Fatalf("expected sha256 mismatch error in output, got:\n%s", string(out))
		}

		got, readErr := os.ReadFile(target)
		if readErr != nil {
			t.Fatalf("original target missing after mismatch: %v", readErr)
		}
		if !bytes.Equal(got, origBytes) || sha256Hex(got) != sha256Hex(origBytes) {
			t.Fatalf("original target was modified despite sha256 mismatch")
		}
		logBytes, logErr := os.ReadFile(logPath)
		if logErr != nil || !strings.Contains(string(logBytes), "staged sha256 mismatch") {
			t.Fatalf("expected mismatch entry in log, got %q (err=%v)", string(logBytes), logErr)
		}
	})

	t.Run("cli_diff_and_apply_roundtrip", func(t *testing.T) {
		dir := t.TempDir()
		oldPath := filepath.Join(dir, "v1.bin")
		newPath := filepath.Join(dir, "v2.bin")
		patchPath := filepath.Join(dir, "v1-to-v2.afpatch")
		outPath := filepath.Join(dir, "v2.rebuilt.bin")

		v1 := makeRealisticPayload(601, 512*1024)
		v2 := cloneWithSmallEdits(v1, 602, 100*1024, 250*1024, 768, 128)
		if err := os.WriteFile(oldPath, v1, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(newPath, v2, 0o755); err != nil {
			t.Fatal(err)
		}

		diffCmd := exec.Command(patcherBin, "diff", "--old", oldPath, "--new", newPath, "--out", patchPath)
		diffOut, err := diffCmd.Output()
		if err != nil {
			t.Fatalf("agent-flow-patch diff failed: %v", err)
		}
		var summary struct {
			OldSize   uint64 `json:"old_size"`
			NewSize   uint64 `json:"new_size"`
			PatchSize int64  `json:"patch_size"`
			OldSHA256 string `json:"old_sha256"`
			NewSHA256 string `json:"new_sha256"`
		}
		if err := json.Unmarshal(diffOut, &summary); err != nil {
			t.Fatalf("invalid diff JSON %q: %v", string(diffOut), err)
		}
		if summary.OldSize != uint64(len(v1)) || summary.NewSize != uint64(len(v2)) ||
			summary.OldSHA256 != sha256Hex(v1) || summary.NewSHA256 != sha256Hex(v2) || summary.PatchSize <= 0 {
			t.Fatalf("unexpected diff summary: %+v", summary)
		}

		applyCmd := exec.Command(patcherBin, "apply", "--old", oldPath, "--patch", patchPath, "--out", outPath)
		if applyOut, err := applyCmd.CombinedOutput(); err != nil {
			t.Fatalf("agent-flow-patch apply failed: %v\n%s", err, string(applyOut))
		}
		got, err := os.ReadFile(outPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, v2) || sha256Hex(got) != sha256Hex(v2) {
			t.Fatalf("reconstructed file mismatch from real agent-flow-patch apply")
		}
	})

	t.Run("desktop_windows_patcher_args_compatible_with_binary", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "AgentFlow-windows-amd64.exe")
		staged := filepath.Join(dir, "staged.exe")
		guiSync := filepath.Join(dir, "bin", "agent-flow-gui.exe")
		cliSync := filepath.Join(dir, "bin", "agent-flow.exe")
		logPath := filepath.Join(dir, "patcher.log")

		oldBytes := []byte("old-target")
		newBytes := makeRealisticPayload(507, 4096)
		if err := os.WriteFile(target, oldBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(staged, newBytes, 0o755); err != nil {
			t.Fatal(err)
		}

		args := buildWindowsPatcherArgs(windowsPatcherArgsOptions{
			PID:            0,
			WaitTimeout:    "3s",
			TargetPath:     target,
			StagedPath:     staged,
			ExpectedSHA256: sha256Hex(newBytes),
			AlsoSyncGUI:    guiSync,
			AlsoSyncCLI:    cliSync,
			RelaunchPath:   target,
			SkipRestart:    true,
			LogPath:        logPath,
		})
		cmd := exec.Command(patcherBin, args...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("compiled agent-flow-patch failed with desktop.go args %v: %v\n%s", args, err, string(out))
		}
		for _, p := range []string{target, guiSync, cliSync} {
			got, rErr := os.ReadFile(p)
			if rErr != nil || !bytes.Equal(got, newBytes) {
				t.Fatalf("expected %s updated to staged payload, err=%v", p, rErr)
			}
		}
	})
}
