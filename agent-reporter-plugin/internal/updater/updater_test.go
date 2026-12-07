package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestUpdaterUpToDateCheckOnlyReplaceAndMismatch(t *testing.T) {
	oldBytes := []byte("agent-reporter-v1-old")
	newBytes := []byte("agent-reporter-v2-new-payload")
	oldSHA := sha256Hex(oldBytes)
	newSHA := sha256Hex(newBytes)

	var servedPayload atomic.Value
	servedPayload.Store(newBytes)
	var manifestSHA atomic.Value
	manifestSHA.Store(newSHA)
	var downloadHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downloads/manifest.json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(manifestResponse{
				Version: "0.2.5",
				Binaries: map[string]manifestEntry{
					"linux-amd64": {
						Filename: "agent-reporter-linux-amd64",
						Size:     int64(len(servedPayload.Load().([]byte))),
						SHA256:   manifestSHA.Load().(string),
						URL:      "/downloads/agent-reporter-linux-amd64",
					},
				},
			})
		case "/downloads/agent-reporter-linux-amd64":
			downloadHits.Add(1)
			_, _ = w.Write(servedPayload.Load().([]byte))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	binPath := filepath.Join(t.TempDir(), "agent-reporter")
	if err := os.WriteFile(binPath, oldBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. CheckOnly sees update available without downloading
	resCheck, err := Run(context.Background(), Options{
		ServerURL:  srv.URL,
		TargetPath: binPath,
		GOOS:       "linux",
		GOARCH:     "amd64",
		CheckOnly:  true,
	})
	if err != nil {
		t.Fatalf("CheckOnly error: %v", err)
	}
	if resCheck.UpToDate || resCheck.Updated {
		t.Fatalf("CheckOnly unexpected flags: %+v", resCheck)
	}
	if resCheck.RemoteSHA256 != newSHA || downloadHits.Load() != 0 {
		t.Fatalf("CheckOnly should not download binary, hits=%d res=%+v", downloadHits.Load(), resCheck)
	}

	// 2. Full update replaces binary and sets executable permissions
	resUpd, err := Run(context.Background(), Options{
		ServerURL:  srv.URL,
		TargetPath: binPath,
		GOOS:       "linux",
		GOARCH:     "amd64",
	})
	if err != nil {
		t.Fatalf("Update error: %v", err)
	}
	if !resUpd.Updated || resUpd.BytesWritten != int64(len(newBytes)) {
		t.Fatalf("unexpected update result: %+v", resUpd)
	}
	gotBytes, err := os.ReadFile(binPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotBytes) != string(newBytes) {
		t.Fatalf("binary content = %q, want %q", string(gotBytes), string(newBytes))
	}

	// 3. Running again sees matching sha256 -> UpToDate without downloading
	hitsBefore := downloadHits.Load()
	resSame, err := Run(context.Background(), Options{
		ServerURL:  srv.URL,
		TargetPath: binPath,
		GOOS:       "linux",
		GOARCH:     "amd64",
	})
	if err != nil {
		t.Fatalf("UpToDate check error: %v", err)
	}
	if !resSame.UpToDate || resSame.Updated || downloadHits.Load() != hitsBefore {
		t.Fatalf("expected UpToDate without download, got %+v (hits %d -> %d)", resSame, hitsBefore, downloadHits.Load())
	}

	// 4. SHA-256 mismatch aborts and leaves existing binary untouched
	manifestSHA.Store(oldSHA)
	servedPayload.Store([]byte("corrupted-bytes"))
	_, err = Run(context.Background(), Options{
		ServerURL:  srv.URL,
		TargetPath: binPath,
		GOOS:       "linux",
		GOARCH:     "amd64",
		Force:      true,
	})
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected sha256 mismatch error, got %v", err)
	}
	afterErrBytes, _ := os.ReadFile(binPath)
	if string(afterErrBytes) != string(newBytes) {
		t.Fatalf("existing binary corrupted after mismatch: %q", string(afterErrBytes))
	}
}

func TestBinaryNameFor(t *testing.T) {
	key, name, err := BinaryNameFor("linux", "amd64")
	if err != nil || key != "linux-amd64" || name != "agent-reporter-linux-amd64" {
		t.Fatalf("linux/amd64 = (%q, %q, %v)", key, name, err)
	}

	key, name, err = BinaryNameFor("windows", "amd64")
	if err != nil || key != "windows-amd64" || name != "AgentReporter-windows-amd64.exe" {
		t.Fatalf("windows/amd64 = (%q, %q, %v)", key, name, err)
	}

	for _, arch := range []string{"arm64", "amd64"} {
		_, _, err = BinaryNameFor("darwin", arch)
		if err == nil || !strings.Contains(err.Error(), "AgentReporter-macos.dmg") {
			t.Fatalf("darwin/%s expected AgentReporter-macos.dmg error, got %v", arch, err)
		}
	}

	if _, _, err := BinaryNameFor("freebsd", "amd64"); err == nil {
		t.Fatalf("expected unsupported platform error")
	}
}
