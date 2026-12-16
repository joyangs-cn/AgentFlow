package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/installer"
)

const windowsPatcherHelperKey = "windows-amd64-patcher"

var startWindowsPatcherCmd = func(cmd *exec.Cmd) error {
	return cmd.Start()
}

// DesktopCheckOptions configures checking for a desktop release via /downloads/manifest.json.
type DesktopCheckOptions struct {
	ServerURL      string
	CurrentVersion string
	TargetPath     string
	GOOS           string
	GOARCH         string
	HTTPClient     *http.Client
}

// DesktopCheckResult describes the remote desktop release status compared to CurrentVersion.
type DesktopCheckResult struct {
	CurrentVersion  string `json:"current_version"`
	RemoteVersion   string `json:"remote_version"`
	Platform        string `json:"platform"`
	Filename        string `json:"filename"`
	DownloadURL     string `json:"download_url"`
	RemoteSHA256    string `json:"remote_sha256,omitempty"`
	RemoteSize      int64  `json:"remote_size,omitempty"`
	RemoteUpdatedAt string `json:"remote_updated_at,omitempty"`
	HasUpdate       bool   `json:"has_update"`
	UpToDate        bool   `json:"up_to_date"`
	CanAutoInstall  bool   `json:"can_auto_install"`
	ManifestFound   bool   `json:"manifest_found"`
	UpdateMode      string `json:"update_mode,omitempty"`
	DeltaHops       int    `json:"delta_hops,omitempty"`
	DeltaTotalSize  int64  `json:"delta_total_size,omitempty"`
	PatcherURL      string `json:"patcher_url,omitempty"`
	PatcherSHA256   string `json:"patcher_sha256,omitempty"`
}

// UpdateProgress reports live progress during an in-app update.
type UpdateProgress struct {
	Status              string `json:"status"` // idle | checking | downloading | verifying | installing | restarting | manual_required | done | error
	Percent             int    `json:"percent"`
	DownloadedBytes     int64  `json:"downloaded_bytes"`
	TotalBytes          int64  `json:"total_bytes"`
	Message             string `json:"message"`
	RemoteVersion       string `json:"remote_version,omitempty"`
	Error               string `json:"error,omitempty"`
	ManualInstallOpened bool   `json:"manual_install_opened,omitempty"`
}

// DesktopApplyOptions configures downloading, verifying, installing, and relaunching a desktop update.
type DesktopApplyOptions struct {
	ServerURL      string
	CurrentVersion string
	TargetPath     string
	UserHome       string
	HomeDir        string
	GOOS           string
	GOARCH         string
	Force          bool
	SkipRestart    bool
	HTTPClient     *http.Client
	OnProgress     func(UpdateProgress)
}

// DesktopApplyResult summarizes the completed desktop update action.
type DesktopApplyResult struct {
	Check               DesktopCheckResult `json:"check"`
	TargetPath          string             `json:"target_path"`
	Updated             bool               `json:"updated"`
	UpToDate            bool               `json:"up_to_date"`
	Restarting          bool               `json:"restarting"`
	ManualInstallOpened bool               `json:"manual_install_opened"`
	Message             string             `json:"message"`
}

// CompareVersions compares two semver-like strings (e.g. "v0.2.13" vs "0.2.12").
// Returns 1 if a > b, -1 if a < b, 0 if equal.
func CompareVersions(a, b string) int {
	pa := parseSemverParts(a)
	pb := parseSemverParts(b)
	maxLen := len(pa)
	if len(pb) > maxLen {
		maxLen = len(pb)
	}
	for i := 0; i < maxLen; i++ {
		va, vb := 0, 0
		if i < len(pa) {
			va = pa[i]
		}
		if i < len(pb) {
			vb = pb[i]
		}
		if va > vb {
			return 1
		}
		if va < vb {
			return -1
		}
	}
	return 0
}

func parseSemverParts(raw string) []int {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(strings.TrimPrefix(s, "v"), "V")
	if idx := strings.IndexAny(s, "-+"); idx >= 0 {
		s = s[:idx]
	}
	if s == "" {
		return nil
	}
	segs := strings.Split(s, ".")
	out := make([]int, 0, len(segs))
	for _, seg := range segs {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			out = append(out, 0)
			continue
		}
		n, err := strconv.Atoi(seg)
		if err != nil {
			out = append(out, 0)
		} else {
			out = append(out, n)
		}
	}
	return out
}

// DesktopPlatformFor maps OS/arch to the server manifest key and downloadable deliverable filename.
func DesktopPlatformFor(goos, goarch string) (platformKey string, filename string, err error) {
	osName := strings.ToLower(strings.TrimSpace(goos))
	archName := strings.ToLower(strings.TrimSpace(goarch))
	if osName == "" {
		osName = runtime.GOOS
	}
	if archName == "" {
		archName = runtime.GOARCH
	}

	switch osName {
	case "darwin":
		return "macos-dmg", "AgentFlow-macos.dmg", nil
	case "windows":
		if archName == "amd64" || archName == "" {
			return "windows-amd64", "AgentFlow-windows-amd64.exe", nil
		}
		return "", "", fmt.Errorf("unsupported windows arch %s", archName)
	case "linux":
		if archName == "amd64" || archName == "" {
			return "linux-amd64", "agent-flow-linux-amd64", nil
		}
		return "", "", fmt.Errorf("unsupported linux arch %s", archName)
	default:
		return "", "", fmt.Errorf("unsupported platform %s/%s", osName, archName)
	}
}

// CheckDesktopUpdate queries ${ServerURL}/downloads/manifest.json for the latest desktop release.
func CheckDesktopUpdate(ctx context.Context, opts DesktopCheckOptions) (DesktopCheckResult, error) {
	res, _, _, err := checkDesktopUpdate(ctx, opts)
	return res, err
}

func checkDesktopUpdate(ctx context.Context, opts DesktopCheckOptions) (DesktopCheckResult, PatchChainPlan, string, error) {
	platformKey, defaultFilename, err := DesktopPlatformFor(opts.GOOS, opts.GOARCH)
	if err != nil {
		return DesktopCheckResult{}, PatchChainPlan{}, "", err
	}

	serverURL := strings.TrimRight(strings.TrimSpace(opts.ServerURL), "/")
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}

	res := DesktopCheckResult{
		CurrentVersion: strings.TrimSpace(opts.CurrentVersion),
		Platform:       platformKey,
		Filename:       defaultFilename,
		DownloadURL:    serverURL + "/downloads/" + defaultFilename,
	}

	manifest, found, err := fetchManifest(ctx, client, serverURL+"/downloads/manifest.json")
	if err != nil {
		return res, PatchChainPlan{}, "", err
	}
	res.ManifestFound = found
	if !found {
		return res, PatchChainPlan{}, "", errors.New(i18n.Pick("服务端暂未开放版本清单 (/downloads/manifest.json)", "server version manifest is unavailable (/downloads/manifest.json)"))
	}

	res.RemoteVersion = strings.TrimSpace(manifest.Version)
	if entry, ok := manifest.Binaries[platformKey]; ok {
		if entry.Filename != "" {
			res.Filename = entry.Filename
		}
		if entry.URL != "" {
			res.DownloadURL = resolveManifestURL(serverURL, entry.URL)
		}
		res.RemoteSHA256 = strings.ToLower(strings.TrimSpace(entry.SHA256))
		res.RemoteSize = entry.Size
		res.RemoteUpdatedAt = strings.TrimSpace(entry.UpdatedAt)
		res.CanAutoInstall = res.DownloadURL != ""
	}

	if res.RemoteVersion != "" {
		cmp := CompareVersions(res.RemoteVersion, res.CurrentVersion)
		res.HasUpdate = cmp > 0
		res.UpToDate = !res.HasUpdate
	}

	var plan PatchChainPlan
	var targetBin string
	if platformKey == "windows-amd64" || platformKey == "linux-amd64" {
		res.UpdateMode = "full"
		if resolvedTarget, tErr := resolveDesktopBinaryTarget(opts.TargetPath); tErr == nil {
			targetBin = resolvedTarget
			if curSHA, shaErr := fileSHA256(targetBin); shaErr == nil && curSHA != "" && res.RemoteSHA256 != "" {
				if resolvedPlan, ok, _ := ResolvePatchChain(
					manifest.Patches[platformKey],
					curSHA,
					res.RemoteSHA256,
					res.RemoteSize,
					defaultMaxPatchHops,
					defaultPatchSizeRatioLim,
				); ok {
					plan = resolvedPlan
					res.UpdateMode = "delta"
					res.DeltaHops = len(resolvedPlan.Hops)
					res.DeltaTotalSize = resolvedPlan.TotalPatchSize
				}
			}
		}
	}

	if platformKey == "windows-amd64" && manifest.Helpers != nil {
		if helper, ok := manifest.Helpers[windowsPatcherHelperKey]; ok {
			rawURL := strings.TrimSpace(helper.URL)
			if rawURL == "" && strings.TrimSpace(helper.Filename) != "" {
				rawURL = "/downloads/" + strings.TrimLeft(strings.TrimSpace(helper.Filename), "/")
			}
			res.PatcherURL = resolveManifestURL(serverURL, rawURL)
			res.PatcherSHA256 = strings.ToLower(strings.TrimSpace(helper.SHA256))
		}
	}

	return res, plan, targetBin, nil
}

// ApplyDesktopUpdate downloads, verifies, installs, and schedules restart for the desktop client.
func ApplyDesktopUpdate(ctx context.Context, opts DesktopApplyOptions) (DesktopApplyResult, error) {
	emit := func(p UpdateProgress) {
		if opts.OnProgress != nil {
			opts.OnProgress(p)
		}
	}

	emit(UpdateProgress{Status: "checking", Percent: 0, Message: i18n.Pick("正在检查服务端最新版本...", "Checking server for latest version...")})

	goos := strings.ToLower(strings.TrimSpace(opts.GOOS))
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := strings.ToLower(strings.TrimSpace(opts.GOARCH))
	if goarch == "" {
		goarch = runtime.GOARCH
	}

	serverURL := strings.TrimRight(strings.TrimSpace(opts.ServerURL), "/")
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}

	check, plan, targetBin, err := checkDesktopUpdate(ctx, DesktopCheckOptions{
		ServerURL:      serverURL,
		CurrentVersion: opts.CurrentVersion,
		TargetPath:     opts.TargetPath,
		GOOS:           goos,
		GOARCH:         goarch,
		HTTPClient:     client,
	})
	if err != nil {
		emit(UpdateProgress{Status: "error", Error: err.Error(), Message: err.Error()})
		return DesktopApplyResult{Check: check}, err
	}

	if !check.HasUpdate && !opts.Force {
		upToDateMsg := i18n.Pick("当前已是最新版本", "Already up to date")
		emit(UpdateProgress{
			Status:        "done",
			Percent:       100,
			RemoteVersion: check.RemoteVersion,
			Message:       upToDateMsg,
		})
		return DesktopApplyResult{
			Check:    check,
			UpToDate: true,
			Message:  upToDateMsg,
		}, nil
	}

	if !check.CanAutoInstall || check.DownloadURL == "" {
		msg := i18n.Pickf("服务端尚未提供当前平台 (%s) 的安装包", "server does not provide an installer for %s yet", check.Platform)
		emit(UpdateProgress{Status: "error", Error: msg, Message: msg, RemoteVersion: check.RemoteVersion})
		return DesktopApplyResult{Check: check}, errors.New(msg)
	}

	// Stage download inside ~/.model-reporter/updates (fallback OS temp dir).
	stageDir := ""
	if strings.TrimSpace(opts.HomeDir) != "" {
		stageDir = filepath.Join(filepath.Clean(opts.HomeDir), "updates")
	} else if defHome, hErr := config.HomeDir(); hErr == nil {
		stageDir = filepath.Join(defHome, "updates")
	}
	if stageDir == "" {
		stageDir = os.TempDir()
	}
	if err := os.MkdirAll(stageDir, 0o700); err != nil {
		stageDir = os.TempDir()
	}

	dlPath := filepath.Join(stageDir, fmt.Sprintf("%s.%d.tmp", check.Filename, time.Now().UnixNano()))
	removeDL := true
	defer func() {
		if removeDL {
			_ = os.Remove(dlPath)
		}
	}()

	var written int64
	var dlSHA string
	usedDelta := false
	emittedFallback := false

	if (goos == "windows" || goos == "linux") && check.UpdateMode == "delta" && len(plan.Hops) > 0 && targetBin != "" {
		emit(UpdateProgress{
			Status:        "downloading",
			Percent:       0,
			TotalBytes:    check.DeltaTotalSize,
			RemoteVersion: check.RemoteVersion,
			Message:       i18n.Pickf("正在增量更新 v%s (%d 跳差分)...", "Downloading delta update v%s (%d hops)...", check.RemoteVersion, check.DeltaHops),
		})
		written, dlSHA, err = ApplyPatchChain(ctx, client, serverURL, targetBin, plan, dlPath, func(done, total int64, pct int) {
			emit(UpdateProgress{
				Status:          "downloading",
				Percent:         pct,
				DownloadedBytes: done,
				TotalBytes:      total,
				RemoteVersion:   check.RemoteVersion,
				Message:         i18n.Pickf("正在增量更新 v%s (%d%%)...", "Applying delta update v%s (%d%%)...", check.RemoteVersion, pct),
			})
		})
		if err == nil && written > 0 {
			usedDelta = true
		} else {
			_ = os.Remove(dlPath)
			emittedFallback = true
			emit(UpdateProgress{
				Status:        "downloading",
				Percent:       0,
				TotalBytes:    check.RemoteSize,
				RemoteVersion: check.RemoteVersion,
				Message:       i18n.Pickf("增量更新失败，已切换完整下载 v%s...", "Delta update failed; switching to full download v%s...", check.RemoteVersion),
			})
		}
	}

	if !usedDelta {
		if !emittedFallback {
			emit(UpdateProgress{
				Status:        "downloading",
				Percent:       0,
				TotalBytes:    check.RemoteSize,
				RemoteVersion: check.RemoteVersion,
				Message:       i18n.Pickf("正在下载 v%s (%s)...", "Downloading v%s (%s)...", check.RemoteVersion, check.Filename),
			})
		}

		written, dlSHA, err = downloadWithProgress(ctx, client, check.DownloadURL, dlPath, check.RemoteSize, func(done, total int64, pct int) {
			emit(UpdateProgress{
				Status:          "downloading",
				Percent:         pct,
				DownloadedBytes: done,
				TotalBytes:      total,
				RemoteVersion:   check.RemoteVersion,
				Message:         i18n.Pickf("正在下载 v%s (%d%%)...", "Downloading v%s (%d%%)...", check.RemoteVersion, pct),
			})
		})
		if err != nil {
			emit(UpdateProgress{Status: "error", Error: err.Error(), Message: err.Error(), RemoteVersion: check.RemoteVersion})
			return DesktopApplyResult{Check: check}, err
		}
	}

	if written == 0 {
		err := errors.New(i18n.Pick("下载的安装包为空", "downloaded installer package is empty"))
		emit(UpdateProgress{Status: "error", Error: err.Error(), Message: err.Error(), RemoteVersion: check.RemoteVersion})
		return DesktopApplyResult{Check: check}, err
	}

	emit(UpdateProgress{
		Status:          "verifying",
		Percent:         90,
		DownloadedBytes: written,
		TotalBytes:      written,
		RemoteVersion:   check.RemoteVersion,
		Message:         i18n.Pick("正在校验安装包 SHA-256 完整性...", "Verifying installer SHA-256 checksum..."),
	})

	if check.RemoteSHA256 != "" && !strings.EqualFold(dlSHA, check.RemoteSHA256) {
		err := fmt.Errorf(i18n.Pick("安装包校验失败 (sha256 mismatch: got %s, want %s)", "installer checksum failed (sha256 mismatch: got %s, want %s)"), shortHexPrefix(dlSHA), shortHexPrefix(check.RemoteSHA256))
		emit(UpdateProgress{Status: "error", Error: err.Error(), Message: err.Error(), RemoteVersion: check.RemoteVersion})
		return DesktopApplyResult{Check: check}, err
	}

	emit(UpdateProgress{
		Status:          "installing",
		Percent:         95,
		DownloadedBytes: written,
		TotalBytes:      written,
		RemoteVersion:   check.RemoteVersion,
		Message:         i18n.Pick("正在安装新版本...", "Installing new version..."),
	})

	switch goos {
	case "darwin":
		targetApp, manualOpened, err := installMacOSDMG(ctx, dlPath, opts.TargetPath, opts.UserHome, opts.SkipRestart)
		if err != nil {
			emit(UpdateProgress{Status: "error", Error: err.Error(), Message: err.Error(), RemoteVersion: check.RemoteVersion})
			return DesktopApplyResult{Check: check, TargetPath: targetApp}, err
		}
		if manualOpened {
			removeDL = false // Keep DMG available while Finder/hdiutil opens it.
			msg := i18n.Pick(
				"安装目录需要系统权限，已自动打开安装包，请将 AgentFlow 拖入 Applications 完成覆盖安装",
				"Administrator permission is required for the install folder. The installer DMG has been opened—drag AgentFlow into Applications to finish updating.",
			)
			emit(UpdateProgress{
				Status:              "manual_required",
				Percent:             100,
				DownloadedBytes:     written,
				TotalBytes:          written,
				RemoteVersion:       check.RemoteVersion,
				ManualInstallOpened: true,
				Message:             msg,
			})
			return DesktopApplyResult{
				Check:               check,
				TargetPath:          targetApp,
				Updated:             false,
				Restarting:          false,
				ManualInstallOpened: true,
				Message:             msg,
			}, nil
		}
		msg := i18n.Pickf("v%s 安装完成，正在重启 AgentFlow...", "v%s installed; restarting AgentFlow...", check.RemoteVersion)
		emit(UpdateProgress{
			Status:          "restarting",
			Percent:         100,
			DownloadedBytes: written,
			TotalBytes:      written,
			RemoteVersion:   check.RemoteVersion,
			Message:         msg,
		})
		return DesktopApplyResult{
			Check:      check,
			TargetPath: targetApp,
			Updated:    true,
			Restarting: !opts.SkipRestart,
			Message:    msg,
		}, nil

	case "windows", "linux":
		if targetBin == "" {
			targetBin, err = resolveDesktopBinaryTarget(opts.TargetPath)
			if err != nil {
				emit(UpdateProgress{Status: "error", Error: err.Error(), Message: err.Error(), RemoteVersion: check.RemoteVersion})
				return DesktopApplyResult{Check: check}, err
			}
		}

		if goos == "windows" {
			expectedSHA := strings.ToLower(strings.TrimSpace(check.RemoteSHA256))
			if expectedSHA == "" {
				expectedSHA = dlSHA
			}
			handedOff, handoffErr := tryWindowsPatcherHandoff(ctx, client, check, targetBin, dlPath, expectedSHA, stageDir, opts)
			if handoffErr == nil && handedOff {
				removeDL = false // Staged binary must remain on disk until the detached patcher finishes replacing targetBin.
				msg := i18n.Pickf("v%s 更新已就绪，正在重启并完成替换...", "v%s update ready; restarting to finish replacement...", check.RemoteVersion)
				emit(UpdateProgress{
					Status:          "restarting",
					Percent:         100,
					DownloadedBytes: written,
					TotalBytes:      written,
					RemoteVersion:   check.RemoteVersion,
					Message:         msg,
				})
				return DesktopApplyResult{
					Check:      check,
					TargetPath: targetBin,
					Updated:    true,
					Restarting: !opts.SkipRestart,
					Message:    msg,
				}, nil
			}
		}

		if err := installBinaryFromDownloadedFile(dlPath, targetBin, goos); err != nil {
			emit(UpdateProgress{Status: "error", Error: err.Error(), Message: err.Error(), RemoteVersion: check.RemoteVersion})
			return DesktopApplyResult{Check: check, TargetPath: targetBin}, err
		}
		if !opts.SkipRestart {
			if err := spawnBinaryRelaunch(targetBin, goos); err != nil {
				msg := i18n.Pickf("已更新至 v%s，请手动重新打开应用: %v", "Updated to v%s. Please relaunch the app manually: %v", check.RemoteVersion, err)
				emit(UpdateProgress{Status: "done", Percent: 100, RemoteVersion: check.RemoteVersion, Message: msg})
				return DesktopApplyResult{Check: check, TargetPath: targetBin, Updated: true, Message: msg}, nil
			}
		}
		msg := i18n.Pickf("v%s 更新完成，正在重启应用...", "v%s updated; restarting application...", check.RemoteVersion)
		emit(UpdateProgress{
			Status:          "restarting",
			Percent:         100,
			DownloadedBytes: written,
			TotalBytes:      written,
			RemoteVersion:   check.RemoteVersion,
			Message:         msg,
		})
		return DesktopApplyResult{
			Check:      check,
			TargetPath: targetBin,
			Updated:    true,
			Restarting: !opts.SkipRestart,
			Message:    msg,
		}, nil

	default:
		return DesktopApplyResult{Check: check}, fmt.Errorf("unsupported platform %s", goos)
	}
}

func downloadWithProgress(ctx context.Context, client *http.Client, url, dstPath string, expectedSize int64, onChunk func(done, total int64, pct int)) (int64, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, "", fmt.Errorf(i18n.Pick("下载更新包失败: %w", "failed to download update: %w"), err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 0, "", fmt.Errorf(i18n.Pick("下载更新包返回状态码 %d", "update download returned status %d"), resp.StatusCode)
	}

	total := resp.ContentLength
	if total <= 0 {
		total = expectedSize
	}

	dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, "", err
	}
	defer dst.Close()

	h := sha256.New()
	buf := make([]byte, 32*1024)
	var written int64
	lastPct := -1
	lastEmit := time.Time{}

	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if _, wErr := dst.Write(chunk); wErr != nil {
				return written, "", wErr
			}
			_, _ = h.Write(chunk)
			written += int64(n)

			pct := 0
			if total > 0 {
				pct = int(written * 88 / total)
				if pct > 88 {
					pct = 88
				}
			}
			if onChunk != nil && (pct >= lastPct+2 || time.Since(lastEmit) >= 120*time.Millisecond) {
				lastPct = pct
				lastEmit = time.Now()
				onChunk(written, total, pct)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return written, "", fmt.Errorf(i18n.Pick("读取下载流失败: %w", "failed to read download stream: %w"), readErr)
		}
	}
	if onChunk != nil {
		onChunk(written, total, 88)
	}
	return written, hex.EncodeToString(h.Sum(nil)), nil
}

func resolveDesktopBinaryTarget(explicitTarget string) (string, error) {
	target := strings.TrimSpace(explicitTarget)
	if target == "" {
		exe, err := os.Executable()
		if err != nil {
			return "", fmt.Errorf(i18n.Pick("无法定位当前程序路径: %w", "cannot locate current executable: %w"), err)
		}
		if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil && resolved != "" {
			exe = resolved
		}
		target = exe
	}
	return filepath.Clean(target), nil
}

func installBinaryFromDownloadedFile(dlPath, targetBin, goos string) error {
	targetDir := filepath.Dir(targetBin)
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(targetDir, ".agent-flow-update-*")
	if err != nil {
		return fmt.Errorf(i18n.Pick("无法在目标目录写入更新 (%s): %w", "cannot write update to target directory (%s): %w"), targetDir, err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	src, err := os.Open(dlPath)
	if err != nil {
		_ = tmpFile.Close()
		return err
	}
	_, copyErr := io.Copy(tmpFile, src)
	_ = src.Close()
	closeErr := tmpFile.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return err
	}
	if err := replaceBinary(tmpPath, targetBin, goos); err != nil {
		return err
	}
	cleanupTmp = false
	return nil
}

func spawnBinaryRelaunch(targetBin, goos string) error {
	var cmd *exec.Cmd
	if strings.EqualFold(goos, "windows") {
		script := fmt.Sprintf(`timeout /T 1 /NOBREAK >NUL & start "" "%s" --open --tab settings`, strings.ReplaceAll(targetBin, `"`, `""`))
		cmd = exec.Command("cmd", "/C", script)
	} else {
		cmd = exec.Command("sh", "-c", `sleep 1; "$1" gui --open --tab settings >/dev/null 2>&1 &`, "_", targetBin)
	}
	configureDetachedNoWindowCmd(cmd)
	return cmd.Start()
}

func resolveMacOSTargetApp(explicitTarget, userHome string) string {
	t := strings.TrimSpace(explicitTarget)
	if t != "" {
		clean := filepath.Clean(t)
		if strings.HasSuffix(strings.ToLower(clean), ".app") {
			return clean
		}
		if idx := strings.Index(strings.ToLower(clean), ".app/"); idx > 0 {
			return clean[:idx+4]
		}
	}
	if exe, err := os.Executable(); err == nil {
		if idx := strings.Index(strings.ToLower(exe), ".app/"); idx > 0 {
			return exe[:idx+4]
		}
	}
	if userHome == "" {
		userHome, _ = os.UserHomeDir()
	}
	candidates := []string{
		"/Applications/AgentFlow.app",
	}
	if userHome != "" {
		candidates = append(candidates, filepath.Join(userHome, "Applications", "AgentFlow.app"))
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return "/Applications/AgentFlow.app"
}

func installMacOSDMG(ctx context.Context, dmgPath, explicitTarget, userHome string, skipRestart bool) (string, bool, error) {
	targetApp := resolveMacOSTargetApp(explicitTarget, userHome)
	parentDir := filepath.Dir(targetApp)

	if !isDirWritable(parentDir) {
		// Fall back cleanly to opening the verified DMG in Finder so the user can drag-install with admin prompt.
		_ = exec.Command("open", dmgPath).Start()
		return targetApp, true, nil
	}

	mntDir, err := os.MkdirTemp("", "agentflow-dmg-mnt-*")
	if err != nil {
		return targetApp, false, err
	}
	defer func() {
		_ = exec.Command("hdiutil", "detach", mntDir, "-force").Run()
		_ = os.RemoveAll(mntDir)
	}()

	attachCmd := exec.CommandContext(ctx, "hdiutil", "attach", dmgPath, "-nobrowse", "-readonly", "-mountpoint", mntDir)
	if out, err := attachCmd.CombinedOutput(); err != nil {
		return targetApp, false, fmt.Errorf(i18n.Pick("挂载 DMG 失败: %s (%w)", "failed to mount DMG: %s (%w)"), strings.TrimSpace(string(out)), err)
	}

	srcApp := filepath.Join(mntDir, "AgentFlow.app")
	if _, err := os.Stat(filepath.Join(srcApp, "Contents", "MacOS", "AgentFlow")); err != nil {
		return targetApp, false, fmt.Errorf(i18n.Pick("DMG 内缺少 AgentFlow.app 主程序: %w", "AgentFlow.app main binary missing from DMG: %w"), err)
	}

	stagingApp := filepath.Join(parentDir, fmt.Sprintf(".AgentFlow.app.new-%d", time.Now().UnixNano()))
	_ = os.RemoveAll(stagingApp)
	dittoCmd := exec.CommandContext(ctx, "ditto", srcApp, stagingApp)
	if out, err := dittoCmd.CombinedOutput(); err != nil {
		_ = os.RemoveAll(stagingApp)
		return targetApp, false, fmt.Errorf(i18n.Pick("复制新版 AgentFlow.app 失败: %s (%w)", "failed to copy updated AgentFlow.app: %s (%w)"), strings.TrimSpace(string(out)), err)
	}
	_ = exec.Command("xattr", "-dr", "com.apple.quarantine", stagingApp).Run()

	// Sync ~/.local/bin/agent-flow from the newly copied bundle if writable.
	if userHome == "" {
		userHome, _ = os.UserHomeDir()
	}
	if userHome != "" {
		newCLI := filepath.Join(stagingApp, "Contents", "MacOS", "agent-flow")
		stableCLI := filepath.Join(userHome, ".local", "bin", "agent-flow")
		if _, statErr := os.Stat(newCLI); statErr == nil {
			_ = installBinaryFromDownloadedFile(newCLI, stableCLI, "darwin")
		}
	}

	backupApp := filepath.Join(parentDir, fmt.Sprintf(".AgentFlow.app.old-%d", time.Now().UnixNano()))
	hasBackup := false
	if _, err := os.Stat(targetApp); err == nil {
		if err := os.Rename(targetApp, backupApp); err != nil {
			_ = os.RemoveAll(stagingApp)
			_ = exec.Command("open", dmgPath).Start()
			return targetApp, true, nil
		}
		hasBackup = true
	}

	if err := os.Rename(stagingApp, targetApp); err != nil {
		if hasBackup {
			_ = os.Rename(backupApp, targetApp)
		}
		_ = os.RemoveAll(stagingApp)
		return targetApp, false, fmt.Errorf(i18n.Pick("替换 %s 失败: %w", "failed to replace %s: %w"), targetApp, err)
	}
	if hasBackup {
		_ = os.RemoveAll(backupApp)
	}

	if !skipRestart {
		cmd := exec.Command("sh", "-c", `sleep 1.0; killall AgentFlow 2>/dev/null || true; sleep 0.5; open -n "$1" --args --open --tab settings`, "_", targetApp)
		configureDetachedNoWindowCmd(cmd)
		if err := cmd.Start(); err != nil {
			return targetApp, false, fmt.Errorf(i18n.Pick("重启新版应用失败: %w", "failed to relaunch updated app: %w"), err)
		}
	}
	return targetApp, false, nil
}

func isDirWritable(dir string) bool {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	f, err := os.CreateTemp(dir, ".af-write-check-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

func shortHexPrefix(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 12 {
		return s[:12]
	}
	return s
}

type windowsPatcherArgsOptions struct {
	PID            int
	WaitTimeout    string
	TargetPath     string
	StagedPath     string
	ExpectedSHA256 string
	AlsoSyncGUI    string
	AlsoSyncCLI    string
	RelaunchPath   string
	SkipRestart    bool
	LogPath        string
}

func buildWindowsPatcherArgs(opts windowsPatcherArgsOptions) []string {
	waitTimeout := strings.TrimSpace(opts.WaitTimeout)
	if waitTimeout == "" {
		waitTimeout = "8s"
	}
	args := []string{
		"replace",
		"--pid", strconv.Itoa(opts.PID),
		"--wait-timeout", waitTimeout,
		"--target", opts.TargetPath,
		"--staged", opts.StagedPath,
		"--expected-sha256", opts.ExpectedSHA256,
	}
	if guiPath := strings.TrimSpace(opts.AlsoSyncGUI); guiPath != "" && !samePathForOS(guiPath, opts.TargetPath, "windows") {
		args = append(args, "--also-sync-gui", guiPath)
	}
	if cliPath := strings.TrimSpace(opts.AlsoSyncCLI); cliPath != "" && !samePathForOS(cliPath, opts.TargetPath, "windows") {
		args = append(args, "--also-sync-cli", cliPath)
	}
	if opts.SkipRestart {
		args = append(args, "--no-relaunch")
	} else {
		relaunchPath := strings.TrimSpace(opts.RelaunchPath)
		if relaunchPath == "" {
			relaunchPath = opts.TargetPath
		}
		args = append(args, "--relaunch", relaunchPath, "--relaunch-args", "--open,--tab,settings")
	}
	if logPath := strings.TrimSpace(opts.LogPath); logPath != "" {
		args = append(args, "--log", logPath)
	}
	return args
}

func tryWindowsPatcherHandoff(
	ctx context.Context,
	client *http.Client,
	check DesktopCheckResult,
	targetBin, stagedPath, expectedSHA, stageDir string,
	opts DesktopApplyOptions,
) (bool, error) {
	patcherPath, err := obtainWindowsPatcher(ctx, client, check, targetBin, stageDir)
	if err != nil {
		return false, err
	}

	args := buildWindowsPatcherArgs(windowsPatcherArgsOptions{
		PID:            os.Getpid(),
		WaitTimeout:    "8s",
		TargetPath:     targetBin,
		StagedPath:     stagedPath,
		ExpectedSHA256: expectedSHA,
		AlsoSyncGUI:    installer.StableGUIBinaryPath(opts.UserHome, opts.HomeDir),
		AlsoSyncCLI:    installer.StableBinaryPath(opts.UserHome, opts.HomeDir),
		RelaunchPath:   targetBin,
		SkipRestart:    opts.SkipRestart,
		LogPath:        filepath.Join(stageDir, "patcher.log"),
	})

	cmd := exec.Command(patcherPath, args...)
	configureDetachedNoWindowCmd(cmd)
	if err := startWindowsPatcherCmd(cmd); err != nil {
		_ = os.Remove(patcherPath)
		return false, err
	}
	return true, nil
}

func obtainWindowsPatcher(
	ctx context.Context,
	client *http.Client,
	check DesktopCheckResult,
	targetBin, stageDir string,
) (string, error) {
	cleanupStalePatchers(stageDir)

	var localCandidates []string
	if strings.TrimSpace(targetBin) != "" {
		localCandidates = append(localCandidates, filepath.Join(filepath.Dir(targetBin), "agent-flow-patch.exe"))
	}
	if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
		if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil && resolved != "" {
			exe = resolved
		}
		cand := filepath.Join(filepath.Dir(exe), "agent-flow-patch.exe")
		if len(localCandidates) == 0 || !samePathForOS(cand, localCandidates[0], "windows") {
			localCandidates = append(localCandidates, cand)
		}
	}

	destPath := filepath.Join(stageDir, fmt.Sprintf("agent-flow-patch.%d.exe", time.Now().UnixNano()))
	wantSHA := strings.ToLower(strings.TrimSpace(check.PatcherSHA256))

	if wantSHA != "" {
		for _, cand := range localCandidates {
			if info, statErr := os.Stat(cand); statErr == nil && !info.IsDir() && info.Size() > 0 {
				if gotSHA, hashErr := fileSHA256(cand); hashErr == nil && strings.EqualFold(gotSHA, wantSHA) {
					if copyErr := copyExecutableFile(cand, destPath); copyErr == nil {
						return destPath, nil
					}
				}
			}
		}
	}

	if patcherURL := strings.TrimSpace(check.PatcherURL); patcherURL != "" {
		written, dlSHA, dlErr := downloadWithProgress(ctx, client, patcherURL, destPath, 0, nil)
		if dlErr != nil {
			_ = os.Remove(destPath)
			return "", dlErr
		}
		if written == 0 {
			_ = os.Remove(destPath)
			return "", errors.New("downloaded windows patcher helper is empty")
		}
		if wantSHA != "" && !strings.EqualFold(dlSHA, wantSHA) {
			_ = os.Remove(destPath)
			return "", fmt.Errorf("windows patcher helper sha256 mismatch: got %s, want %s", shortHexPrefix(dlSHA), shortHexPrefix(wantSHA))
		}
		if err := os.Chmod(destPath, 0o755); err != nil {
			_ = os.Remove(destPath)
			return "", err
		}
		return destPath, nil
	}

	for _, cand := range localCandidates {
		if info, statErr := os.Stat(cand); statErr == nil && !info.IsDir() && info.Size() > 0 {
			if copyErr := copyExecutableFile(cand, destPath); copyErr == nil {
				return destPath, nil
			}
		}
	}
	return "", errors.New("windows patcher helper unavailable")
}

func copyExecutableFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return os.Chmod(dst, 0o755)
}

func cleanupStalePatchers(stageDir string) {
	entries, err := os.ReadDir(stageDir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-1 * time.Hour)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasPrefix(name, "agent-flow-patch.") || !strings.HasSuffix(name, ".exe") {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr == nil && info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(stageDir, name))
		}
	}
}

func samePathForOS(a, b, goos string) bool {
	ca := filepath.Clean(strings.TrimSpace(a))
	cb := filepath.Clean(strings.TrimSpace(b))
	if strings.EqualFold(goos, "windows") {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}
