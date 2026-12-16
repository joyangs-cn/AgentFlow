package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
)

// Options configures a self-update check or binary replacement.
type Options struct {
	ServerURL      string
	TargetPath     string
	CurrentVersion string
	GOOS           string
	GOARCH         string
	CheckOnly      bool
	Force          bool
	HTTPClient     *http.Client
}

// Result reports the outcome of a self-update check or execution.
type Result struct {
	CurrentVersion string
	RemoteVersion  string
	Platform       string
	Filename       string
	TargetPath     string
	DownloadURL    string
	CurrentSHA256  string
	RemoteSHA256   string
	Updated        bool
	UpToDate       bool
	BytesWritten   int64
}

type manifestResponse struct {
	Version  string                        `json:"version"`
	Binaries map[string]manifestEntry      `json:"binaries"`
	Helpers  map[string]manifestEntry      `json:"helpers,omitempty"`
	Patches  map[string][]ManifestPatchEntry `json:"patches,omitempty"`
}

type manifestEntry struct {
	Filename  string `json:"filename"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
	URL       string `json:"url"`
	UpdatedAt string `json:"updated_at"`
}

// BinaryNameFor maps OS and architecture to the server's download platform key and filename.
func BinaryNameFor(goos, goarch string) (platformKey string, filename string, err error) {
	osName := strings.ToLower(strings.TrimSpace(goos))
	archName := strings.ToLower(strings.TrimSpace(goarch))
	if osName == "" {
		osName = runtime.GOOS
	}
	if archName == "" {
		archName = runtime.GOARCH
	}

	switch osName + "/" + archName {
	case "darwin/arm64", "darwin/amd64":
		return "", "", errors.New(i18n.Pick("macOS 请直接下载安装 AgentFlow-macos.dmg 桌面客户端", "On macOS, please download and install the AgentFlow-macos.dmg desktop client"))
	case "linux/amd64":
		return "linux-amd64", "agent-flow-linux-amd64", nil
	case "windows/amd64":
		return "windows-amd64", "AgentFlow-windows-amd64.exe", nil
	default:
		return "", "", fmt.Errorf("unsupported platform %s/%s (supported: linux/amd64, windows/amd64)", osName, archName)
	}
}

// Run checks for a newer binary on the AgentFlow server and replaces TargetPath atomically.
func Run(ctx context.Context, opts Options) (Result, error) {
	goos := strings.TrimSpace(opts.GOOS)
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := strings.TrimSpace(opts.GOARCH)
	if goarch == "" {
		goarch = runtime.GOARCH
	}

	platformKey, defaultFilename, err := BinaryNameFor(goos, goarch)
	if err != nil {
		return Result{}, err
	}

	targetPath := strings.TrimSpace(opts.TargetPath)
	if targetPath == "" {
		exe, exeErr := os.Executable()
		if exeErr != nil {
			return Result{}, fmt.Errorf("resolve current executable: %w", exeErr)
		}
		if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil && resolved != "" {
			exe = resolved
		}
		targetPath = exe
	}

	serverURL := strings.TrimRight(strings.TrimSpace(opts.ServerURL), "/")
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}

	curSHA, err := fileSHA256(targetPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return Result{}, fmt.Errorf("hash current binary %s: %w", targetPath, err)
	}

	res := Result{
		CurrentVersion: opts.CurrentVersion,
		Platform:       platformKey,
		Filename:       defaultFilename,
		TargetPath:     targetPath,
		DownloadURL:    serverURL + "/downloads/" + defaultFilename,
		CurrentSHA256:  curSHA,
	}

	manifest, foundManifest, err := fetchManifest(ctx, client, serverURL+"/downloads/manifest.json")
	if err != nil {
		return res, err
	}

	if foundManifest {
		res.RemoteVersion = manifest.Version
		if entry, ok := manifest.Binaries[platformKey]; ok {
			if entry.Filename != "" {
				res.Filename = entry.Filename
			}
			if entry.URL != "" {
				res.DownloadURL = resolveManifestURL(serverURL, entry.URL)
			}
			res.RemoteSHA256 = strings.ToLower(strings.TrimSpace(entry.SHA256))
		}
	}

	if !opts.Force && res.CurrentSHA256 != "" && res.RemoteSHA256 != "" && strings.EqualFold(res.CurrentSHA256, res.RemoteSHA256) {
		res.UpToDate = true
		return res, nil
	}

	if opts.CheckOnly {
		return res, nil
	}

	targetDir := filepath.Dir(targetPath)
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return res, fmt.Errorf("create target directory %s: %w", targetDir, err)
	}

	tmpFile, err := os.CreateTemp(targetDir, ".agent-flow-update-*")
	if err != nil {
		return res, fmt.Errorf("create temp file in %s: %w", targetDir, err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	written, dlSHA, err := downloadToFile(ctx, client, res.DownloadURL, tmpFile)
	_ = tmpFile.Close()
	if err != nil {
		return res, err
	}
	if written == 0 {
		return res, errors.New("downloaded binary is empty")
	}
	if res.RemoteSHA256 != "" && !strings.EqualFold(dlSHA, res.RemoteSHA256) {
		return res, fmt.Errorf("sha256 mismatch: got %s, want %s", dlSHA, res.RemoteSHA256)
	}

	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return res, fmt.Errorf("chmod temp binary: %w", err)
	}

	if err := replaceBinary(tmpPath, targetPath, goos); err != nil {
		return res, err
	}
	cleanupTmp = false

	res.RemoteSHA256 = dlSHA
	res.BytesWritten = written
	res.Updated = true
	return res, nil
}

func fetchManifest(ctx context.Context, client *http.Client, url string) (manifestResponse, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return manifestResponse{}, false, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return manifestResponse{}, false, fmt.Errorf("fetch manifest %s: %w", url, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return manifestResponse{}, false, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return manifestResponse{}, false, fmt.Errorf("manifest request %s returned status %d", url, resp.StatusCode)
	}

	var parsed manifestResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&parsed); err != nil {
		return manifestResponse{}, false, fmt.Errorf("decode manifest: %w", err)
	}
	return parsed, true, nil
}

func downloadToFile(ctx context.Context, client *http.Client, url string, dst *os.File) (int64, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, "", fmt.Errorf("download binary %s: %w", url, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 0, "", fmt.Errorf("download %s returned status %d", url, resp.StatusCode)
	}

	h := sha256.New()
	written, err := io.Copy(dst, io.TeeReader(resp.Body, h))
	if err != nil {
		return 0, "", fmt.Errorf("write binary: %w", err)
	}
	return written, hex.EncodeToString(h.Sum(nil)), nil
}

func replaceBinary(tmpPath, targetPath, goos string) error {
	if strings.EqualFold(goos, "windows") {
		if _, err := os.Stat(targetPath); err == nil {
			oldPath := targetPath + ".old"
			_ = os.Remove(oldPath)
			if err := os.Rename(targetPath, oldPath); err != nil {
				return fmt.Errorf("move existing windows binary aside: %w", err)
			}
		}
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("replace binary %s: %w", targetPath, err)
	}
	return nil
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
