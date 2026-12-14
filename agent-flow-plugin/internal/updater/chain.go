package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	defaultMaxPatchHops      = 8
	defaultPatchSizeRatioLim = 0.75
)

// ManifestPatchEntry describes a single-step binary delta patch published in manifest.json / chain.json.
type ManifestPatchEntry struct {
	FromVersion string `json:"from_version"`
	ToVersion   string `json:"to_version"`
	FromSHA256  string `json:"from_sha256"`
	ToSHA256    string `json:"to_sha256"`
	Filename    string `json:"filename"`
	Size        int64  `json:"size"`
	SHA256      string `json:"sha256"`
	URL         string `json:"url"`
	Format      string `json:"format,omitempty"`
	CreatedAt   string `json:"created_at,omitempty"`
}

// PatchChainPlan holds an ordered sequence of single-step delta patches to reconstruct TargetSHA256.
type PatchChainPlan struct {
	Hops           []ManifestPatchEntry `json:"hops"`
	TotalPatchSize int64                `json:"total_patch_size"`
	TargetSHA256   string               `json:"target_sha256"`
}

// ResolvePatchChain finds the shortest sequence of single-step delta patches from currentSHA256
// to targetSHA256 via BFS, ignoring cycles cleanly and enforcing hop count and size ratio limits.
func ResolvePatchChain(
	entries []ManifestPatchEntry,
	currentSHA256, targetSHA256 string,
	fullSize int64,
	maxHops int,
	sizeRatioLimit float64,
) (PatchChainPlan, bool, string) {
	cur := strings.ToLower(strings.TrimSpace(currentSHA256))
	tgt := strings.ToLower(strings.TrimSpace(targetSHA256))
	if cur == "" || tgt == "" {
		return PatchChainPlan{}, false, "missing current or target sha256"
	}
	if cur == tgt {
		return PatchChainPlan{}, false, "current sha256 already matches target"
	}
	if len(entries) == 0 {
		return PatchChainPlan{}, false, "no delta patches available"
	}

	if maxHops <= 0 {
		maxHops = defaultMaxPatchHops
	}
	if sizeRatioLimit <= 0 {
		sizeRatioLimit = defaultPatchSizeRatioLim
	}

	adj := make(map[string][]ManifestPatchEntry)
	for _, e := range entries {
		from := strings.ToLower(strings.TrimSpace(e.FromSHA256))
		to := strings.ToLower(strings.TrimSpace(e.ToSHA256))
		if from == "" || to == "" || from == to {
			continue
		}
		if f := strings.TrimSpace(e.Format); f != "" && !strings.EqualFold(f, "afd1") {
			continue
		}
		if strings.TrimSpace(e.URL) == "" && strings.TrimSpace(e.Filename) == "" {
			continue
		}
		if e.Size < 0 {
			continue
		}
		norm := e
		norm.FromSHA256 = from
		norm.ToSHA256 = to
		norm.SHA256 = strings.ToLower(strings.TrimSpace(e.SHA256))
		adj[from] = append(adj[from], norm)
	}

	if len(adj[cur]) == 0 {
		return PatchChainPlan{}, false, "no matching patch chain from current sha256"
	}

	visited := map[string]bool{cur: true}
	bestSize := map[string]int64{cur: 0}
	parentEdge := make(map[string]ManifestPatchEntry)
	frontier := []string{cur}

	found := false
	for len(frontier) > 0 && !found {
		var nextFrontier []string
		nextBestSize := make(map[string]int64)
		nextParent := make(map[string]ManifestPatchEntry)

		for _, u := range frontier {
			uSize := bestSize[u]
			for _, edge := range adj[u] {
				v := edge.ToSHA256
				if visited[v] {
					continue
				}
				candSize := uSize + edge.Size
				if prevSize, seen := nextBestSize[v]; !seen || candSize < prevSize {
					if !seen {
						nextFrontier = append(nextFrontier, v)
					}
					nextBestSize[v] = candSize
					nextParent[v] = edge
				}
			}
		}

		for _, v := range nextFrontier {
			visited[v] = true
			bestSize[v] = nextBestSize[v]
			parentEdge[v] = nextParent[v]
			if v == tgt {
				found = true
			}
		}
		frontier = nextFrontier
	}

	if !found {
		return PatchChainPlan{}, false, "no matching patch chain to target sha256"
	}

	var revHops []ManifestPatchEntry
	node := tgt
	for node != cur {
		edge, ok := parentEdge[node]
		if !ok {
			return PatchChainPlan{}, false, "broken patch chain path"
		}
		revHops = append(revHops, edge)
		node = edge.FromSHA256
		if len(revHops) > len(entries)+1 {
			return PatchChainPlan{}, false, "patch chain cycle detected"
		}
	}

	if len(revHops) > maxHops {
		return PatchChainPlan{}, false, fmt.Sprintf("patch chain requires %d hops (limit %d)", len(revHops), maxHops)
	}

	hops := make([]ManifestPatchEntry, len(revHops))
	var totalSize int64
	for i := range revHops {
		hop := revHops[len(revHops)-1-i]
		hops[i] = hop
		totalSize += hop.Size
	}

	if fullSize > 0 {
		limitBytes := int64(float64(fullSize) * sizeRatioLimit)
		if totalSize >= limitBytes {
			return PatchChainPlan{}, false, fmt.Sprintf("patch chain size %d exceeds ratio limit against full size %d", totalSize, fullSize)
		}
	}

	return PatchChainPlan{
		Hops:           hops,
		TotalPatchSize: totalSize,
		TargetSHA256:   tgt,
	}, true, ""
}

// ApplyPatchChain reads baseFilePath, downloads each delta hop sequentially into temp files,
// verifies patch and intermediate/final SHA-256 digests, and writes the final binary atomically to dstPath.
func ApplyPatchChain(
	ctx context.Context,
	client *http.Client,
	serverURL, baseFilePath string,
	plan PatchChainPlan,
	dstPath string,
	onProgress func(done, total int64, pct int),
) (int64, string, error) {
	if len(plan.Hops) == 0 {
		return 0, "", errors.New("patch chain plan has no hops")
	}
	baseFilePath = strings.TrimSpace(baseFilePath)
	dstPath = strings.TrimSpace(dstPath)
	if baseFilePath == "" {
		return 0, "", errors.New("base binary path is required")
	}
	if dstPath == "" {
		return 0, "", errors.New("destination binary path is required")
	}
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	serverURL = strings.TrimRight(strings.TrimSpace(serverURL), "/")

	currBytes, err := os.ReadFile(baseFilePath)
	if err != nil {
		return 0, "", fmt.Errorf("read base binary %s: %w", baseFilePath, err)
	}
	currSHA := sha256HexBytes(currBytes)

	expectedStart := strings.ToLower(strings.TrimSpace(plan.Hops[0].FromSHA256))
	if expectedStart != "" && !strings.EqualFold(currSHA, expectedStart) {
		return 0, "", fmt.Errorf("base binary sha256 mismatch: got %s, want %s", shortHexPrefix(currSHA), shortHexPrefix(expectedStart))
	}

	totalPatchBytes := plan.TotalPatchSize
	if totalPatchBytes <= 0 {
		for _, h := range plan.Hops {
			if h.Size > 0 {
				totalPatchBytes += h.Size
			}
		}
	}

	dstDir := filepath.Dir(dstPath)
	if mkErr := os.MkdirAll(dstDir, 0o755); mkErr != nil {
		return 0, "", fmt.Errorf("create destination directory %s: %w", dstDir, mkErr)
	}
	patchTmpDir, err := os.MkdirTemp(dstDir, ".af-patches-*")
	if err != nil {
		return 0, "", fmt.Errorf("create temporary patch directory: %w", err)
	}
	defer os.RemoveAll(patchTmpDir)

	var downloadedSoFar int64
	hopCount := len(plan.Hops)

	for i, hop := range plan.Hops {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return 0, "", ctxErr
		}
		if wantFrom := strings.ToLower(strings.TrimSpace(hop.FromSHA256)); wantFrom != "" && !strings.EqualFold(currSHA, wantFrom) {
			return 0, "", fmt.Errorf("hop %d base sha256 mismatch: got %s, want %s", i, shortHexPrefix(currSHA), shortHexPrefix(wantFrom))
		}

		rawURL := strings.TrimSpace(hop.URL)
		if rawURL == "" && strings.TrimSpace(hop.Filename) != "" {
			rawURL = "/downloads/patches/" + strings.TrimLeft(strings.TrimSpace(hop.Filename), "/")
		}
		hopURL := resolveManifestURL(serverURL, rawURL)
		if hopURL == "" {
			return 0, "", fmt.Errorf("patch hop %d missing download URL", i)
		}

		patchPath := filepath.Join(patchTmpDir, fmt.Sprintf("hop-%d.afpatch", i))
		hopWritten, patchSHA, dlErr := downloadWithProgress(ctx, client, hopURL, patchPath, hop.Size, func(hopDone, hopTotal int64, _ int) {
			if onProgress == nil {
				return
			}
			overallDone := downloadedSoFar + hopDone
			overallTotal := totalPatchBytes
			if overallTotal <= 0 && hopTotal > 0 {
				overallTotal = downloadedSoFar + hopTotal*int64(hopCount-i)
			}
			pct := 0
			if overallTotal > 0 {
				pct = int(overallDone * 88 / overallTotal)
				if pct > 88 {
					pct = 88
				}
			} else {
				pct = (i * 88) / hopCount
			}
			onProgress(overallDone, overallTotal, pct)
		})
		if dlErr != nil {
			return 0, "", fmt.Errorf("download patch hop %d: %w", i, dlErr)
		}
		if hopWritten == 0 {
			return 0, "", fmt.Errorf("downloaded patch hop %d is empty", i)
		}
		if wantPatchSHA := strings.ToLower(strings.TrimSpace(hop.SHA256)); wantPatchSHA != "" && !strings.EqualFold(patchSHA, wantPatchSHA) {
			return 0, "", fmt.Errorf("patch hop %d sha256 mismatch: got %s, want %s", i, shortHexPrefix(patchSHA), shortHexPrefix(wantPatchSHA))
		}
		downloadedSoFar += hopWritten

		patchBytes, readErr := os.ReadFile(patchPath)
		_ = os.Remove(patchPath)
		if readErr != nil {
			return 0, "", fmt.Errorf("read downloaded patch hop %d: %w", i, readErr)
		}

		nextBytes, applyErr := applyDeltaPatch(currBytes, patchBytes)
		if applyErr != nil {
			return 0, "", fmt.Errorf("apply patch hop %d (%s->%s): %w", i, hop.FromVersion, hop.ToVersion, applyErr)
		}
		nextSHA := sha256HexBytes(nextBytes)
		if wantToSHA := strings.ToLower(strings.TrimSpace(hop.ToSHA256)); wantToSHA != "" && !strings.EqualFold(nextSHA, wantToSHA) {
			return 0, "", fmt.Errorf("reconstructed binary sha256 mismatch at hop %d: got %s, want %s", i, shortHexPrefix(nextSHA), shortHexPrefix(wantToSHA))
		}

		currBytes = nextBytes
		currSHA = nextSHA
	}

	if wantTarget := strings.ToLower(strings.TrimSpace(plan.TargetSHA256)); wantTarget != "" && !strings.EqualFold(currSHA, wantTarget) {
		return 0, "", fmt.Errorf("final reconstructed binary sha256 mismatch: got %s, want %s", shortHexPrefix(currSHA), shortHexPrefix(wantTarget))
	}

	if onProgress != nil {
		totalOut := totalPatchBytes
		if totalOut <= 0 || downloadedSoFar > totalOut {
			totalOut = downloadedSoFar
		}
		onProgress(downloadedSoFar, totalOut, 88)
	}

	tmpOut, err := os.CreateTemp(dstDir, ".af-reconstructed-*")
	if err != nil {
		return 0, "", fmt.Errorf("create reconstructed temp file in %s: %w", dstDir, err)
	}
	tmpOutPath := tmpOut.Name()
	cleanupTmpOut := true
	defer func() {
		if cleanupTmpOut {
			_ = os.Remove(tmpOutPath)
		}
	}()

	if _, err := tmpOut.Write(currBytes); err != nil {
		_ = tmpOut.Close()
		return 0, "", fmt.Errorf("write reconstructed binary: %w", err)
	}
	if err := tmpOut.Close(); err != nil {
		return 0, "", fmt.Errorf("close reconstructed binary: %w", err)
	}
	if err := os.Chmod(tmpOutPath, 0o755); err != nil {
		return 0, "", fmt.Errorf("chmod reconstructed binary: %w", err)
	}
	if err := replaceBinary(tmpOutPath, dstPath, runtime.GOOS); err != nil {
		return 0, "", fmt.Errorf("install reconstructed binary %s: %w", dstPath, err)
	}
	cleanupTmpOut = false

	return int64(len(currBytes)), currSHA, nil
}

func sha256HexBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func resolveManifestURL(serverURL, rawURL string) string {
	u := strings.TrimSpace(rawURL)
	if u == "" {
		return ""
	}
	if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
		return u
	}
	base := strings.TrimRight(strings.TrimSpace(serverURL), "/")
	if base == "" {
		return u
	}
	return base + "/" + strings.TrimLeft(u, "/")
}
