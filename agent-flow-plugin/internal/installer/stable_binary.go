package installer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func binaryName() string {
	if runtime.GOOS == "windows" {
		return "agent-flow.exe"
	}
	return "agent-flow"
}

func resolveUserHomeOrOS(userHome string) string {
	if trimmed := strings.TrimSpace(userHome); trimmed != "" {
		return filepath.Clean(trimmed)
	}
	if h, err := os.UserHomeDir(); err == nil && strings.TrimSpace(h) != "" {
		return filepath.Clean(h)
	}
	return ""
}

func mrHomeOrDefault(userHome, modelReporterHome string) string {
	if trimmed := strings.TrimSpace(modelReporterHome); trimmed != "" {
		return filepath.Clean(trimmed)
	}
	if h := resolveUserHomeOrOS(userHome); h != "" {
		return filepath.Join(h, ".model-reporter")
	}
	return filepath.Join(".model-reporter")
}

// StableBinaryPath returns the primary permanent, quarantine-free CLI installation path.
func StableBinaryPath(userHome, modelReporterHome string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(mrHomeOrDefault(userHome, modelReporterHome), "bin", "agent-flow.exe")
	}
	if h := resolveUserHomeOrOS(userHome); h != "" {
		return filepath.Join(h, ".local", "bin", "agent-flow")
	}
	return filepath.Join(mrHomeOrDefault(userHome, modelReporterHome), "bin", "agent-flow")
}

// FallbackStableBinaryPath returns the secondary permanent CLI path inside ~/.model-reporter/bin.
func FallbackStableBinaryPath(userHome, modelReporterHome string) string {
	return filepath.Join(mrHomeOrDefault(userHome, modelReporterHome), "bin", binaryName())
}

// StableGUIBinaryPath returns the permanent GUI-subsystem binary path on Windows
// (~/.model-reporter/bin/agent-flow-gui.exe), or StableBinaryPath on other OSes.
func StableGUIBinaryPath(userHome, modelReporterHome string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(mrHomeOrDefault(userHome, modelReporterHome), "bin", "agent-flow-gui.exe")
	}
	return StableBinaryPath(userHome, modelReporterHome)
}

// IsAppTranslocationOrBundlePath reports whether p points inside a macOS AppTranslocation path,
// an app bundle (.app/Contents/MacOS/), or a Downloads folder.
func IsAppTranslocationOrBundlePath(p string) bool {
	lower := strings.ToLower(filepath.ToSlash(strings.TrimSpace(p)))
	if lower == "" {
		return false
	}
	return strings.Contains(lower, "/apptranslocation/") ||
		strings.Contains(lower, ".app/contents/macos/") ||
		strings.Contains(lower, "/downloads/")
}

// IsUnstableBinaryPath reports whether p is empty, inside an ephemeral/bundle/downloads location,
// or an explicit path that does not exist as a non-directory file on disk.
func IsUnstableBinaryPath(p string) bool {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return true
	}
	lower := strings.ToLower(filepath.ToSlash(trimmed))
	for _, needle := range []string{
		"/apptranslocation/",
		"/var/folders/",
		"/private/var/folders/",
		"/tmp/",
		"/private/tmp/",
		"/appdata/local/temp/",
		".app/contents/macos/",
		"/downloads/",
	} {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	if strings.ContainsAny(trimmed, `/\`) {
		info, err := os.Stat(trimmed)
		if err != nil || info.IsDir() {
			return true
		}
	}
	return false
}

// ExtractBinaryPathsFromDetail parses comma-separated binary paths from DoctorItem.Detail
// suffixes like "(binary: ...)", "(warning: binary not found: ...)", and their Chinese equivalents.
func ExtractBinaryPathsFromDetail(detail string) []string {
	var out []string
	seen := make(map[string]bool)

	markers := []string{
		"(warning: binary not found:",
		"(binary:",
		"（警告：未找到可执行文件：",
		"（可执行文件：",
		"(警告：未找到可执行文件：",
		"(可执行文件：",
	}
	for _, marker := range markers {
		rest := detail
		for {
			idx := strings.Index(rest, marker)
			if idx < 0 {
				break
			}
			after := rest[idx+len(marker):]
			end := strings.IndexAny(after, ")）")
			var inner string
			if end < 0 {
				inner = after
				rest = ""
			} else {
				inner = after[:end]
				rest = after[end+1:]
			}
			for _, part := range strings.Split(inner, ",") {
				p := strings.TrimSpace(part)
				if p != "" && !seen[p] {
					seen[p] = true
					out = append(out, p)
				}
			}
		}
	}
	return out
}

const (
	peSubsystemWindowsGUI uint16 = 2
	peSubsystemWindowsCUI uint16 = 3
)

// PatchWindowsPESubsystemToConsole converts a Windows PE32/PE32+ binary from
// IMAGE_SUBSYSTEM_WINDOWS_GUI (2) to IMAGE_SUBSYSTEM_WINDOWS_CUI (3) so CLI hook
// invocations properly inherit stdin/stdout pipes when launched via cmd.exe or PowerShell.
// Authenticode-signed binaries (non-empty security directory) are returned unmodified.
func PatchWindowsPESubsystemToConsole(data []byte) ([]byte, bool) {
	if len(data) < 0x40 || data[0] != 'M' || data[1] != 'Z' {
		return data, false
	}
	peOff := binary.LittleEndian.Uint32(data[0x3C:0x40])
	if uint64(peOff)+24+96 > uint64(len(data)) {
		return data, false
	}
	if data[peOff] != 'P' || data[peOff+1] != 'E' || data[peOff+2] != 0 || data[peOff+3] != 0 {
		return data, false
	}

	optOff := int(peOff) + 24
	magic := binary.LittleEndian.Uint16(data[optOff : optOff+2])
	var numRVAOff, dataDirOff int
	switch magic {
	case 0x010b: // PE32
		numRVAOff = optOff + 92
		dataDirOff = optOff + 96
	case 0x020b: // PE32+
		numRVAOff = optOff + 108
		dataDirOff = optOff + 112
	default:
		return data, false
	}
	if numRVAOff+4 > len(data) || dataDirOff > len(data) {
		return data, false
	}

	numRVA := binary.LittleEndian.Uint32(data[numRVAOff : numRVAOff+4])
	if numRVA > 4 && dataDirOff+4*8+8 <= len(data) {
		secSize := binary.LittleEndian.Uint32(data[dataDirOff+36 : dataDirOff+40])
		if secSize != 0 {
			return data, false
		}
	}

	subsys := binary.LittleEndian.Uint16(data[optOff+68 : optOff+70])
	if subsys != peSubsystemWindowsGUI {
		return data, false
	}

	patched := make([]byte, len(data))
	copy(patched, data)
	binary.LittleEndian.PutUint16(patched[optOff+68:optOff+70], peSubsystemWindowsCUI)
	return patched, true
}

// EnsureStableBinary atomically copies sourceBinary to a permanent, quarantine-free CLI
// destination (StableBinaryPath or FallbackStableBinaryPath). On Windows, if sourceBinary
// is a GUI-subsystem executable, the staged CLI copy is patched to WINDOWS_CUI so hook
// commands properly receive stdin and write stdout under Windows shells.
func EnsureStableBinary(userHome, modelReporterHome, sourceBinary string) (string, error) {
	candidates := []string{
		StableBinaryPath(userHome, modelReporterHome),
		FallbackStableBinaryPath(userHome, modelReporterHome),
	}
	return stageStableExecutable(candidates, sourceBinary, true)
}

// EnsureStableGUIBinary atomically copies sourceBinary to StableGUIBinaryPath without
// altering its PE subsystem, preserving WINDOWS_GUI for silent autostart and consent popups.
func EnsureStableGUIBinary(userHome, modelReporterHome, sourceBinary string) (string, error) {
	candidates := []string{
		StableGUIBinaryPath(userHome, modelReporterHome),
	}
	return stageStableExecutable(candidates, sourceBinary, false)
}

func stageStableExecutable(candidates []string, sourceBinary string, patchToConsole bool) (string, error) {
	src := strings.TrimSpace(sourceBinary)
	if src == "" {
		return "", errors.New("source binary path is required")
	}
	srcInfo, err := os.Stat(src)
	if err != nil {
		return "", fmt.Errorf("stat source binary %s: %w", src, err)
	}
	if srcInfo.IsDir() || !srcInfo.Mode().IsRegular() {
		return "", fmt.Errorf("source binary %s is not a regular file", src)
	}

	var uniqueCandidates []string
	seen := make(map[string]bool)
	for _, c := range candidates {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		clean := filepath.Clean(c)
		if !seen[clean] {
			seen[clean] = true
			uniqueCandidates = append(uniqueCandidates, clean)
		}
	}
	if len(uniqueCandidates) == 0 {
		return "", errors.New("no candidate stable binary paths available")
	}

	var rawSrcHash string
	var patchedBytes []byte
	var patchedHash string
	var patchedLoaded bool
	var patchedChanged bool

	loadPatched := func() ([]byte, string, bool, error) {
		if patchedLoaded {
			return patchedBytes, patchedHash, patchedChanged, nil
		}
		raw, rErr := os.ReadFile(src)
		if rErr != nil {
			return nil, "", false, fmt.Errorf("read source binary %s: %w", src, rErr)
		}
		out, changed := PatchWindowsPESubsystemToConsole(raw)
		sum := sha256.Sum256(out)
		patchedBytes = out
		patchedHash = hex.EncodeToString(sum[:])
		patchedChanged = changed
		patchedLoaded = true
		return patchedBytes, patchedHash, patchedChanged, nil
	}

	var lastErr error
	for _, target := range uniqueCandidates {
		dir := filepath.Dir(target)
		if mkErr := os.MkdirAll(dir, 0o755); mkErr != nil {
			lastErr = fmt.Errorf("create binary dir %s: %w", dir, mkErr)
			continue
		}

		needConsolePatch := patchToConsole && (runtime.GOOS == "windows" || strings.HasSuffix(strings.ToLower(target), ".exe"))

		if dstInfo, statErr := os.Stat(target); statErr == nil && !dstInfo.IsDir() {
			if os.SameFile(srcInfo, dstInfo) && !IsAppTranslocationOrBundlePath(target) && !hasQuarantineXattr(target) {
				if !needConsolePatch {
					return tryWindowsShortPath(target), nil
				}
				// Even if same file, verify whether it needs console subsystem check when not locked.
				if _, _, changed, pErr := loadPatched(); pErr == nil && !changed {
					return tryWindowsShortPath(target), nil
				}
			}

			var expectedHash string
			if needConsolePatch {
				var pErr error
				_, expectedHash, _, pErr = loadPatched()
				if pErr != nil {
					return "", pErr
				}
			} else {
				if rawSrcHash == "" {
					var hErr error
					rawSrcHash, hErr = fileSHA256Hex(src)
					if hErr != nil {
						return "", fmt.Errorf("hash source binary %s: %w", src, hErr)
					}
				}
				expectedHash = rawSrcHash
			}

			if dstHash, hashErr := fileSHA256Hex(target); hashErr == nil && dstHash == expectedHash && !hasQuarantineXattr(target) {
				if dstInfo.Mode().Perm()&0o111 == 0 {
					_ = os.Chmod(target, 0o755)
				}
				return tryWindowsShortPath(target), nil
			}
		}

		if needConsolePatch {
			data, _, changed, pErr := loadPatched()
			if pErr != nil {
				lastErr = pErr
				continue
			}
			if changed {
				if writeErr := atomicWriteExecutable(bytes.NewReader(data), target); writeErr != nil {
					lastErr = writeErr
					continue
				}
				return tryWindowsShortPath(target), nil
			}
		}

		if copyErr := atomicCopyExecutable(src, target); copyErr != nil {
			lastErr = copyErr
			continue
		}
		return tryWindowsShortPath(target), nil
	}

	if lastErr != nil {
		return "", lastErr
	}
	return "", errors.New("failed to install stable binary")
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

func hasQuarantineXattr(path string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/bin/xattr", "-p", "com.apple.quarantine", path)
	return cmd.Run() == nil
}

func atomicCopyExecutable(src, dst string) error {
	srcFile, err := os.Open(src)
	if err != nil {
		return fmt.Errorf("open source binary %s: %w", src, err)
	}
	defer srcFile.Close()
	return atomicWriteExecutable(srcFile, dst)
}

func atomicWriteExecutable(r io.Reader, dst string) error {
	dir := filepath.Dir(dst)
	tmpFile, err := os.CreateTemp(dir, ".agent-flow-bin-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp binary in %s: %w", dir, err)
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := io.Copy(tmpFile, r); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("copy binary to %s: %w", tmpPath, err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp binary %s: %w", tmpPath, err)
	}
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return fmt.Errorf("chmod temp binary %s: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		return fmt.Errorf("rename temp binary to %s: %w", dst, err)
	}
	cleanup = false
	return nil
}
