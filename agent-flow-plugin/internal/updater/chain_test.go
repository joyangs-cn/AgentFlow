package updater

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func makeMockPatch(fromData, toData []byte) []byte {
	return []byte(fmt.Sprintf("MOCKDELTA:%s:%s", sha256Hex(fromData), string(toData)))
}

func mockApplyDelta(oldData, patchData []byte) ([]byte, error) {
	prefix := "MOCKDELTA:" + sha256Hex(oldData) + ":"
	raw := string(patchData)
	if !strings.HasPrefix(raw, prefix) {
		return nil, fmt.Errorf("mock delta mismatch for base %s", shortHexPrefix(sha256Hex(oldData)))
	}
	return []byte(strings.TrimPrefix(raw, prefix)), nil
}

func TestResolvePatchChainSingleMultiShortestAndSizeTieBreak(t *testing.T) {
	shaA := strings.Repeat("a", 64)
	shaB := strings.Repeat("b", 64)
	shaC := strings.Repeat("c", 64)
	shaD := strings.Repeat("d", 64)

	entries := []ManifestPatchEntry{
		{FromVersion: "0.1.0", ToVersion: "0.2.0", FromSHA256: strings.ToUpper(shaA), ToSHA256: shaB, Filename: "a-b.afpatch", Size: 500, URL: "/downloads/patches/a-b.afpatch", Format: "afd1"},
		{FromVersion: "0.2.0", ToVersion: "0.3.0", FromSHA256: shaB, ToSHA256: shaD, Filename: "b-d.afpatch", Size: 300, URL: "/downloads/patches/b-d.afpatch", Format: "afd1"},
		{FromVersion: "0.1.0", ToVersion: "0.2.1", FromSHA256: shaA, ToSHA256: shaC, Filename: "a-c.afpatch", Size: 100, URL: "/downloads/patches/a-c.afpatch", Format: "afd1"},
		{FromVersion: "0.2.1", ToVersion: "0.3.0", FromSHA256: shaC, ToSHA256: shaD, Filename: "c-d.afpatch", Size: 150, URL: "/downloads/patches/c-d.afpatch", Format: "afd1"},
	}

	// Tie-breaker among two 2-hop paths chooses smaller total patch size (100+150 = 250 vs 500+300 = 800).
	plan, ok, reason := ResolvePatchChain(entries, shaA, shaD, 1000, 8, 0.75)
	if !ok {
		t.Fatalf("expected valid patch chain, got reason=%q", reason)
	}
	if len(plan.Hops) != 2 || plan.TotalPatchSize != 250 || plan.TargetSHA256 != shaD {
		t.Fatalf("unexpected plan: %+v", plan)
	}
	if plan.Hops[0].Filename != "a-c.afpatch" || plan.Hops[1].Filename != "c-d.afpatch" {
		t.Fatalf("expected smaller 2-hop path a-c -> c-d, got %+v", plan.Hops)
	}

	// Shortest hop count wins over 2-hop chain when a 1-hop entry exists.
	withDirect := append(entries, ManifestPatchEntry{
		FromVersion: "0.1.0", ToVersion: "0.3.0", FromSHA256: shaA, ToSHA256: shaD, Filename: "a-d.afpatch", Size: 400, URL: "/downloads/patches/a-d.afpatch", Format: "afd1",
	})
	directPlan, ok, reason := ResolvePatchChain(withDirect, shaA, shaD, 1000, 8, 0.75)
	if !ok || len(directPlan.Hops) != 1 || directPlan.Hops[0].Filename != "a-d.afpatch" {
		t.Fatalf("expected 1-hop shortest path, ok=%v reason=%q plan=%+v", ok, reason, directPlan)
	}
}

func TestResolvePatchChainCyclesLimitsAndInvalidInputs(t *testing.T) {
	shaA := strings.Repeat("1", 64)
	shaB := strings.Repeat("2", 64)
	shaC := strings.Repeat("3", 64)
	shaD := strings.Repeat("4", 64)

	// Pure cycle A <-> B with unreachable C must terminate cleanly.
	cycleEntries := []ManifestPatchEntry{
		{FromSHA256: shaA, ToSHA256: shaA, Filename: "self.afpatch", Size: 10, URL: "/p/self"},
		{FromSHA256: shaA, ToSHA256: shaB, Filename: "a-b.afpatch", Size: 100, URL: "/p/ab"},
		{FromSHA256: shaB, ToSHA256: shaA, Filename: "b-a.afpatch", Size: 100, URL: "/p/ba"},
	}
	if _, ok, _ := ResolvePatchChain(cycleEntries, shaA, shaC, 1000, 8, 0.75); ok {
		t.Fatalf("expected unreachable target through cycle to return false")
	}

	// Cycle with side branch B -> C still finds A -> B -> C.
	branchEntries := append(cycleEntries, ManifestPatchEntry{
		FromSHA256: shaB, ToSHA256: shaC, Filename: "b-c.afpatch", Size: 100, URL: "/p/bc",
	})
	plan, ok, reason := ResolvePatchChain(branchEntries, shaA, shaC, 1000, 8, 0.75)
	if !ok || len(plan.Hops) != 2 {
		t.Fatalf("expected 2-hop path despite cycle, ok=%v reason=%q plan=%+v", ok, reason, plan)
	}

	// Ratio limit (>= 75%) rejects delta plan.
	_, ok, reason = ResolvePatchChain(branchEntries, shaA, shaC, 250, 8, 0.75) // 200 >= int64(250*0.75)=187
	if ok || !strings.Contains(reason, "ratio") {
		t.Fatalf("expected ratio limit rejection, ok=%v reason=%q", ok, reason)
	}

	// Max hops limit rejects 3-hop chain when maxHops=2.
	threeHops := append(branchEntries, ManifestPatchEntry{
		FromSHA256: shaC, ToSHA256: shaD, Filename: "c-d.afpatch", Size: 100, URL: "/p/cd",
	})
	if _, ok, reason := ResolvePatchChain(threeHops, shaA, shaD, 10000, 2, 0.75); ok || !strings.Contains(reason, "hops") {
		t.Fatalf("expected maxHops rejection, ok=%v reason=%q", ok, reason)
	}

	// Same current and target SHA rejected.
	if _, ok, _ := ResolvePatchChain(threeHops, shaA, shaA, 10000, 8, 0.75); ok {
		t.Fatalf("expected identical sha to return false")
	}
}

func TestApplyPatchChainMultiHopSuccessAndCleanup(t *testing.T) {
	restore := SetDeltaApplier(mockApplyDelta)
	defer restore()

	v1 := []byte("agentflow-binary-v0.2.19")
	v2 := []byte("agentflow-binary-v0.2.20-with-more-bytes")
	v3 := []byte("agentflow-binary-v0.2.21-final-release")

	p1 := makeMockPatch(v1, v2)
	p2 := makeMockPatch(v2, v3)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downloads/patches/p1.afpatch":
			_, _ = w.Write(p1)
		case "/downloads/patches/p2.afpatch":
			_, _ = w.Write(p2)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	entries := []ManifestPatchEntry{
		{
			FromVersion: "0.2.19",
			ToVersion:   "0.2.20",
			FromSHA256:  sha256Hex(v1),
			ToSHA256:    sha256Hex(v2),
			Filename:    "p1.afpatch",
			Size:        int64(len(p1)),
			SHA256:      sha256Hex(p1),
			URL:         "/downloads/patches/p1.afpatch",
			Format:      "afd1",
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
			Format:      "afd1",
		},
	}

	plan, ok, reason := ResolvePatchChain(entries, sha256Hex(v1), sha256Hex(v3), 10000, 8, 0.75)
	if !ok {
		t.Fatalf("ResolvePatchChain failed: %s", reason)
	}

	workDir := t.TempDir()
	basePath := filepath.Join(workDir, "base.bin")
	if err := os.WriteFile(basePath, v1, 0o755); err != nil {
		t.Fatal(err)
	}
	dstPath := filepath.Join(workDir, "out", "reconstructed.bin")

	var mu sync.Mutex
	var pcts []int
	written, finalSHA, err := ApplyPatchChain(context.Background(), srv.Client(), srv.URL, basePath, plan, dstPath, func(done, total int64, pct int) {
		mu.Lock()
		pcts = append(pcts, pct)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("ApplyPatchChain failed: %v", err)
	}
	if written != int64(len(v3)) || finalSHA != sha256Hex(v3) {
		t.Fatalf("unexpected ApplyPatchChain output: written=%d sha=%s want=%s", written, finalSHA, sha256Hex(v3))
	}
	gotBytes, err := os.ReadFile(dstPath)
	if err != nil || string(gotBytes) != string(v3) {
		t.Fatalf("reconstructed file mismatch: err=%v got=%q want=%q", err, string(gotBytes), string(v3))
	}
	if len(pcts) == 0 || pcts[len(pcts)-1] != 88 {
		t.Fatalf("expected progress reaching 88%%, got %v", pcts)
	}

	// Ensure no leftover .af-patches-* temp directories remain.
	outEntries, err := os.ReadDir(filepath.Dir(dstPath))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range outEntries {
		if strings.HasPrefix(e.Name(), ".af-patches-") || strings.HasPrefix(e.Name(), ".af-reconstructed-") {
			t.Fatalf("found leftover temp entry %s", e.Name())
		}
	}
}

func TestApplyPatchChainFailuresAndUnavailableEngine(t *testing.T) {
	v1 := []byte("base-v1")
	v2 := []byte("target-v2")
	p1 := makeMockPatch(v1, v2)

	serveBytes := p1
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/downloads/patches/p1.afpatch" {
			_, _ = w.Write(serveBytes)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	plan := PatchChainPlan{
		Hops: []ManifestPatchEntry{
			{
				FromVersion: "0.2.20",
				ToVersion:   "0.2.21",
				FromSHA256:  sha256Hex(v1),
				ToSHA256:    sha256Hex(v2),
				Filename:    "p1.afpatch",
				Size:        int64(len(p1)),
				SHA256:      sha256Hex(p1),
				URL:         "/downloads/patches/p1.afpatch",
			},
		},
		TotalPatchSize: int64(len(p1)),
		TargetSHA256:   sha256Hex(v2),
	}

	dir := t.TempDir()
	basePath := filepath.Join(dir, "base.bin")
	dstPath := filepath.Join(dir, "dst.bin")

	// 1. Unavailable delta engine returns ErrDeltaEngineUnavailable.
	restoreUnavail := SetDeltaApplier(nil)
	if err := os.WriteFile(basePath, v1, 0o755); err != nil {
		t.Fatal(err)
	}
	_, _, err := ApplyPatchChain(context.Background(), srv.Client(), srv.URL, basePath, plan, dstPath, nil)
	restoreUnavail()
	if !errors.Is(err, ErrDeltaEngineUnavailable) {
		t.Fatalf("expected ErrDeltaEngineUnavailable, got %v", err)
	}
	if _, statErr := os.Stat(dstPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("dstPath should not exist after failed apply")
	}

	restore := SetDeltaApplier(mockApplyDelta)
	defer restore()

	// 2. Patch SHA-256 mismatch fails before applying.
	serveBytes = []byte("tampered-patch")
	_, _, err = ApplyPatchChain(context.Background(), srv.Client(), srv.URL, basePath, plan, dstPath, nil)
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected patch sha256 mismatch error, got %v", err)
	}

	// 3. Base file SHA-256 mismatch fails immediately.
	serveBytes = p1
	if err := os.WriteFile(basePath, []byte("wrong-base"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, _, err = ApplyPatchChain(context.Background(), srv.Client(), srv.URL, basePath, plan, dstPath, nil)
	if err == nil || !strings.Contains(err.Error(), "base binary sha256 mismatch") {
		t.Fatalf("expected base binary sha256 mismatch error, got %v", err)
	}

	// 4. Reconstructed ToSHA256 mismatch fails and cleans up.
	if err := os.WriteFile(basePath, v1, 0o755); err != nil {
		t.Fatal(err)
	}
	restoreWrong := SetDeltaApplier(func(oldData, patchData []byte) ([]byte, error) {
		return []byte("unexpected-output"), nil
	})
	defer restoreWrong()
	_, _, err = ApplyPatchChain(context.Background(), srv.Client(), srv.URL, basePath, plan, dstPath, nil)
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected reconstructed sha256 mismatch error, got %v", err)
	}
}
