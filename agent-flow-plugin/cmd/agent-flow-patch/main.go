package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modelreporter/agent-flow/internal/delta"
	"modelreporter/agent-flow/internal/installer"
)

const (
	defaultWaitTimeout  = 8 * time.Second
	defaultRelaunchArgs = "--open,--tab,settings"
	replaceMaxAttempts = 15
	syncMaxAttempts    = 5
	syncRetryDelay     = 200 * time.Millisecond
)

var (
	renameFile           = os.Rename
	replaceRetryInterval = 200 * time.Millisecond
)

type diffJSONOutput struct {
	OldSize   uint64 `json:"old_size"`
	NewSize   uint64 `json:"new_size"`
	PatchSize int64  `json:"patch_size"`
	OldSHA256 string `json:"old_sha256"`
	NewSHA256 string `json:"new_sha256"`
}

type replaceOptions struct {
	PID            int
	WaitTimeout    time.Duration
	Target         string
	Staged         string
	ExpectedSHA256 string
	AlsoSyncGUI    string
	AlsoSyncCLI    string
	Relaunch       string
	NoRelaunch     bool
	RelaunchArgs   string
	LogPath        string
}

func main() {
	if err := runCLI(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "agent-flow-patch: %v\n", err)
		os.Exit(1)
	}
}

func runCLI(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		printUsage(stderr)
		return errors.New("subcommand or --target/--staged required")
	}

	switch args[0] {
	case "diff":
		return runDiffCmd(args[1:], stdout, stderr)
	case "apply":
		return runApplyCmd(args[1:], stdout, stderr)
	case "replace":
		return runReplaceCmd(args[1:], stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return nil
	default:
		if strings.HasPrefix(args[0], "-") {
			return runReplaceCmd(args, stderr)
		}
		printUsage(stderr)
		return fmt.Errorf("unknown subcommand %q", args[0])
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  agent-flow-patch diff --old <path> --new <path> --out <patchPath>")
	fmt.Fprintln(w, "  agent-flow-patch apply --old <path> --patch <patchPath> --out <newPath>")
	fmt.Fprintln(w, "  agent-flow-patch replace --target <path> --staged <path> [options]")
}

func runDiffCmd(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("diff", flag.ContinueOnError)
	fs.SetOutput(stderr)
	oldPath := fs.String("old", "", "old file path")
	newPath := fs.String("new", "", "new file path")
	outPath := fs.String("out", "", "output patch file path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*oldPath) == "" || strings.TrimSpace(*newPath) == "" || strings.TrimSpace(*outPath) == "" {
		return errors.New("diff requires --old, --new, and --out")
	}

	hdr, err := delta.DiffFiles(*oldPath, *newPath, *outPath)
	if err != nil {
		return err
	}
	info, err := os.Stat(*outPath)
	if err != nil {
		return err
	}

	summary := diffJSONOutput{
		OldSize:   hdr.OldSize,
		NewSize:   hdr.NewSize,
		PatchSize: info.Size(),
		OldSHA256: hdr.OldSHA256,
		NewSHA256: hdr.NewSHA256,
	}
	enc := json.NewEncoder(stdout)
	return enc.Encode(summary)
}

func runApplyCmd(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("apply", flag.ContinueOnError)
	fs.SetOutput(stderr)
	oldPath := fs.String("old", "", "old file path")
	patchPath := fs.String("patch", "", "input patch file path")
	outPath := fs.String("out", "", "reconstructed output file path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*oldPath) == "" || strings.TrimSpace(*patchPath) == "" || strings.TrimSpace(*outPath) == "" {
		return errors.New("apply requires --old, --patch, and --out")
	}

	hdr, err := delta.ApplyFiles(*oldPath, *patchPath, *outPath)
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintf(stdout, "applied patch -> %s (%d bytes, sha256=%s)\n", *outPath, hdr.NewSize, hdr.NewSHA256)
	return nil
}

func runReplaceCmd(args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("replace", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var opts replaceOptions
	fs.IntVar(&opts.PID, "pid", 0, "PID of main process to wait for (<=0 skips wait)")
	fs.DurationVar(&opts.WaitTimeout, "wait-timeout", defaultWaitTimeout, "wait timeout before force terminating PID")
	fs.StringVar(&opts.Target, "target", "", "main executable path to replace")
	fs.StringVar(&opts.Staged, "staged", "", "reconstructed verified new binary path")
	fs.StringVar(&opts.ExpectedSHA256, "expected-sha256", "", "expected SHA-256 hex of staged file")
	fs.StringVar(&opts.AlsoSyncGUI, "also-sync-gui", "", "optional secondary stable GUI binary path")
	fs.StringVar(&opts.AlsoSyncCLI, "also-sync-cli", "", "optional stable CLI binary path (PE GUI->CUI patched on Windows)")
	fs.StringVar(&opts.Relaunch, "relaunch", "", "executable to relaunch after replacement (default --target; 'none' skips)")
	fs.BoolVar(&opts.NoRelaunch, "no-relaunch", false, "skip relaunching after replacement")
	fs.StringVar(&opts.RelaunchArgs, "relaunch-args", defaultRelaunchArgs, "comma-separated relaunch arguments")
	fs.StringVar(&opts.LogPath, "log", "", "append-only diagnostic log path")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(opts.Target) == "" || strings.TrimSpace(opts.Staged) == "" {
		return errors.New("replace requires --target and --staged")
	}
	return executeReplace(opts)
}

func executeReplace(opts replaceOptions) error {
	logger := openPatchLogger(opts.LogPath)
	defer logger.Close()
	logf := logger.Logf

	target := filepath.Clean(strings.TrimSpace(opts.Target))
	staged := filepath.Clean(strings.TrimSpace(opts.Staged))
	expectedSHA := strings.ToLower(strings.TrimSpace(opts.ExpectedSHA256))

	relaunchPath, shouldRelaunch := resolveRelaunchTarget(target, opts.Relaunch, opts.NoRelaunch)
	relaunchArgs := parseRelaunchArgs(opts.RelaunchArgs)

	logf("start replace target=%s staged=%s pid=%d timeout=%s relaunch=%v(%s)",
		target, staged, opts.PID, opts.WaitTimeout, shouldRelaunch, relaunchPath)

	// 1. Validate staged file and verify expected SHA-256 before waiting/killing or modifying target.
	stagedInfo, err := os.Stat(staged)
	if err != nil {
		logf("error: stat staged %s: %v", staged, err)
		return fmt.Errorf("stat staged file %s: %w", staged, err)
	}
	if stagedInfo.IsDir() || !stagedInfo.Mode().IsRegular() || stagedInfo.Size() == 0 {
		logf("error: invalid staged file %s (dir=%v size=%d)", staged, stagedInfo.IsDir(), stagedInfo.Size())
		return fmt.Errorf("invalid staged file %s", staged)
	}

	stagedSHA, err := fileSHA256Hex(staged)
	if err != nil {
		logf("error: hash staged %s: %v", staged, err)
		return fmt.Errorf("hash staged file %s: %w", staged, err)
	}
	if expectedSHA != "" && !strings.EqualFold(stagedSHA, expectedSHA) {
		logf("error: staged sha256 mismatch got=%s expected=%s", stagedSHA, expectedSHA)
		return fmt.Errorf("staged sha256 mismatch: got %s, want %s", stagedSHA, expectedSHA)
	}
	logf("verified staged file sha256=%s size=%d", stagedSHA, stagedInfo.Size())

	// 2. Wait for main process to exit (force terminate after timeout).
	if opts.PID > 0 {
		if waitErr := waitAndStopProcess(opts.PID, opts.WaitTimeout, logf); waitErr != nil {
			logf("warning: waitAndStopProcess(%d): %v", opts.PID, waitErr)
		}
	}

	// 3. Stage copy inside target directory so final rename stays on the same filesystem.
	targetDir := filepath.Dir(target)
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		logf("error: mkdir %s: %v", targetDir, err)
		if shouldRelaunch {
			if _, statErr := os.Stat(target); statErr == nil {
				_ = relaunchDetached(relaunchPath, relaunchArgs, logf)
			}
		}
		return fmt.Errorf("create target dir %s: %w", targetDir, err)
	}

	localTmp, err := copyFileToTemp(staged, targetDir, ".agent-flow-new-*.tmp", 0o755)
	if err != nil {
		logf("error: stage copy in %s: %v", targetDir, err)
		if shouldRelaunch {
			if _, statErr := os.Stat(target); statErr == nil {
				_ = relaunchDetached(relaunchPath, relaunchArgs, logf)
			}
		}
		return fmt.Errorf("stage copy in %s: %w", targetDir, err)
	}
	removeLocalTmp := true
	defer func() {
		if removeLocalTmp {
			_ = os.Remove(localTmp)
		}
	}()

	// Re-verify staged copy hash if expectedSHA was supplied (or against stagedSHA).
	if tmpSHA, hErr := fileSHA256Hex(localTmp); hErr != nil || tmpSHA != stagedSHA {
		logf("error: copied temp sha mismatch err=%v", hErr)
		if shouldRelaunch {
			if _, statErr := os.Stat(target); statErr == nil {
				_ = relaunchDetached(relaunchPath, relaunchArgs, logf)
			}
		}
		return errors.New("copied temp binary integrity check failed")
	}

	// 4. Backup target -> replace with retry loop (15 x 200ms) -> rollback on failure.
	_, statErr := os.Stat(target)
	targetExists := statErr == nil
	backupPath := fmt.Sprintf("%s.bak.%d", target, time.Now().UnixNano())
	hasBackup := false
	replaced := false
	var lastReplaceErr error

	for attempt := 1; attempt <= replaceMaxAttempts; attempt++ {
		if targetExists && !hasBackup {
			if err := renameFile(target, backupPath); err != nil {
				lastReplaceErr = fmt.Errorf("backup target rename: %w", err)
				logf("attempt %d/%d backup failed: %v", attempt, replaceMaxAttempts, err)
				if attempt < replaceMaxAttempts {
					time.Sleep(replaceRetryInterval)
				}
				continue
			}
			hasBackup = true
			logf("backed up target %s -> %s", target, backupPath)
		}

		if err := renameFile(localTmp, target); err != nil {
			lastReplaceErr = fmt.Errorf("replace target rename: %w", err)
			logf("attempt %d/%d replace failed: %v", attempt, replaceMaxAttempts, err)
			if attempt < replaceMaxAttempts {
				time.Sleep(replaceRetryInterval)
			}
			continue
		}

		replaced = true
		removeLocalTmp = false
		logf("replaced target %s on attempt %d", target, attempt)
		break
	}

	if !replaced {
		logf("error: replacement failed after %d attempts: %v", replaceMaxAttempts, lastReplaceErr)
		if hasBackup {
			rollbackErr := retryRename(backupPath, target, 5, 100*time.Millisecond)
			if rollbackErr != nil {
				logf("error: rollback failed (%s -> %s): %v", backupPath, target, rollbackErr)
			} else {
				logf("rolled back backup %s -> %s", backupPath, target)
			}
		}
		if shouldRelaunch {
			if _, stErr := os.Stat(target); stErr == nil {
				_ = relaunchDetached(relaunchPath, relaunchArgs, logf)
			}
		}
		return lastReplaceErr
	}

	// 5. Best-effort sync secondary GUI and CLI binaries with retry & .old fallback.
	if guiPath := strings.TrimSpace(opts.AlsoSyncGUI); guiPath != "" && !isSamePath(guiPath, target) {
		if err := syncSecondaryBinary(staged, guiPath, false, logf); err != nil {
			logf("warning: sync gui %s failed: %v", guiPath, err)
		}
	}
	if cliPath := strings.TrimSpace(opts.AlsoSyncCLI); cliPath != "" && !isSamePath(cliPath, target) && !isSamePath(cliPath, opts.AlsoSyncGUI) {
		if err := syncSecondaryBinary(staged, cliPath, true, logf); err != nil {
			logf("warning: sync cli %s failed: %v", cliPath, err)
		}
	}

	// 6. Clean up backup and staged file.
	if hasBackup {
		if err := os.Remove(backupPath); err != nil {
			logf("warning: cleanup backup %s: %v", backupPath, err)
		} else {
			logf("cleaned up backup %s", backupPath)
		}
	}
	if err := os.Remove(staged); err != nil && !errors.Is(err, os.ErrNotExist) {
		logf("warning: cleanup staged %s: %v", staged, err)
	} else {
		logf("cleaned up staged %s", staged)
	}

	// 7. Relaunch target detached.
	if shouldRelaunch {
		if err := relaunchDetached(relaunchPath, relaunchArgs, logf); err != nil {
			logf("error: relaunch %s: %v", relaunchPath, err)
			return fmt.Errorf("relaunch %s: %w", relaunchPath, err)
		}
	} else {
		logf("relaunch skipped")
	}

	logf("replace completed successfully")
	return nil
}

func syncSecondaryBinary(srcPath, dstPath string, patchConsole bool, logf func(string, ...any)) error {
	dst := filepath.Clean(dstPath)
	dstDir := filepath.Dir(dst)
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", dstDir, err)
	}

	needConsolePatch := patchConsole && (runtime.GOOS == "windows" || strings.HasSuffix(strings.ToLower(dst), ".exe"))
	var tmpPath string
	var err error

	if needConsolePatch {
		raw, rErr := os.ReadFile(srcPath)
		if rErr != nil {
			return fmt.Errorf("read staged binary: %w", rErr)
		}
		patched, changed := installer.PatchWindowsPESubsystemToConsole(raw)
		if changed {
			logf("patched Windows PE subsystem GUI->CUI for %s", dst)
		} else {
			logf("Windows PE subsystem unchanged for %s", dst)
		}
		tmpPath, err = writeBytesToTemp(patched, dstDir, ".agent-flow-sync-*.tmp", 0o755)
	} else {
		tmpPath, err = copyFileToTemp(srcPath, dstDir, ".agent-flow-sync-*.tmp", 0o755)
	}
	if err != nil {
		return err
	}

	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	var lastErr error
	for attempt := 1; attempt <= syncMaxAttempts; attempt++ {
		var oldBackup string
		if _, statErr := os.Stat(dst); statErr == nil {
			oldCandidate := dst + ".old"
			if remErr := os.Remove(oldCandidate); remErr != nil && !errors.Is(remErr, os.ErrNotExist) {
				oldCandidate = fmt.Sprintf("%s.old.%d", dst, time.Now().UnixNano())
			}
			if renErr := os.Rename(dst, oldCandidate); renErr == nil {
				oldBackup = oldCandidate
			}
		}

		if renErr := os.Rename(tmpPath, dst); renErr != nil {
			lastErr = renErr
			if oldBackup != "" {
				_ = os.Rename(oldBackup, dst)
			}
			logf("sync attempt %d/%d (%s) failed: %v", attempt, syncMaxAttempts, dst, renErr)
			if attempt < syncMaxAttempts {
				time.Sleep(syncRetryDelay)
			}
			continue
		}

		cleanupTmp = false
		if oldBackup != "" {
			_ = os.Remove(oldBackup)
		}
		logf("synced secondary binary %s", dst)
		return nil
	}
	return lastErr
}

func resolveRelaunchTarget(target, relaunch string, noRelaunch bool) (string, bool) {
	if noRelaunch {
		return "", false
	}
	r := strings.TrimSpace(relaunch)
	if strings.EqualFold(r, "none") {
		return "", false
	}
	if r == "" {
		return target, true
	}
	return filepath.Clean(r), true
}

func parseRelaunchArgs(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func relaunchDetached(binPath string, args []string, logf func(string, ...any)) error {
	cmd := exec.Command(binPath, args...)
	configureDetachedNoWindowCmd(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
		_ = cmd.Process.Release()
	}
	logf("relaunched detached %s args=%v pid=%d", binPath, args, pid)
	return nil
}

func retryRename(src, dst string, attempts int, delay time.Duration) error {
	var err error
	for i := 0; i < attempts; i++ {
		if err = renameFile(src, dst); err == nil {
			return nil
		}
		if i+1 < attempts {
			time.Sleep(delay)
		}
	}
	return err
}

func copyFileToTemp(srcPath, dir, pattern string, mode os.FileMode) (string, error) {
	src, err := os.Open(srcPath)
	if err != nil {
		return "", err
	}
	defer src.Close()

	tmp, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := io.Copy(tmp, src); err != nil {
		_ = tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Chmod(tmpPath, mode); err != nil {
		return "", err
	}
	cleanup = false
	return tmpPath, nil
}

func writeBytesToTemp(data []byte, dir, pattern string, mode os.FileMode) (string, error) {
	tmp, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Chmod(tmpPath, mode); err != nil {
		return "", err
	}
	cleanup = false
	return tmpPath, nil
}

func fileSHA256Hex(path string) (string, error) {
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

func isSamePath(a, b string) bool {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a == "" || b == "" {
		return false
	}
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if runtime.GOOS == "windows" {
		if strings.EqualFold(ca, cb) {
			return true
		}
	} else if ca == cb {
		return true
	}
	ia, ea := os.Stat(ca)
	ib, eb := os.Stat(cb)
	if ea == nil && eb == nil && os.SameFile(ia, ib) {
		return true
	}
	return false
}

type patchLogger struct {
	f *os.File
}

func openPatchLogger(path string) *patchLogger {
	path = strings.TrimSpace(path)
	if path == "" {
		return &patchLogger{}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return &patchLogger{}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return &patchLogger{}
	}
	return &patchLogger{f: f}
}

func (l *patchLogger) Logf(format string, args ...any) {
	if l == nil || l.f == nil {
		return
	}
	ts := time.Now().UTC().Format(time.RFC3339Nano)
	msg := fmt.Sprintf(format, args...)
	_, _ = fmt.Fprintf(l.f, "[%s] %s\n", ts, msg)
}

func (l *patchLogger) Close() {
	if l != nil && l.f != nil {
		_ = l.f.Close()
		l.f = nil
	}
}
