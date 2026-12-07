//go:build windows

package installer

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modAdvapi32 = syscall.NewLazyDLL("advapi32.dll")
	modKernel32 = syscall.NewLazyDLL("kernel32.dll")

	procRegOpenKeyExW          = modAdvapi32.NewProc("RegOpenKeyExW")
	procRegEnumKeyExW          = modAdvapi32.NewProc("RegEnumKeyExW")
	procRegQueryValueExW       = modAdvapi32.NewProc("RegQueryValueExW")
	procRegCloseKey            = modAdvapi32.NewProc("RegCloseKey")
	procGetLogicalDriveStrings = modKernel32.NewProc("GetLogicalDriveStringsW")
	procGetDriveTypeW          = modKernel32.NewProc("GetDriveTypeW")
)

const (
	hkeyCurrentUser  = uintptr(0x80000001)
	hkeyLocalMachine = uintptr(0x80000002)
	regKeyRead       = uint32(0x20019)
	regKeyWow6464    = uint32(0x0100)
	regSuccess       = uintptr(0)
	regNoMoreItems   = uintptr(259)
	regTypeSZ        = uint32(1)
	regTypeExpandSZ  = uint32(2)
	driveFixed       = uint32(3)
)

func detectOSApp(target Target, homeDir string, opts Options) string {
	keywords := targetAppKeywords(target)
	if len(keywords) == 0 {
		return ""
	}

	// 1. Check standard Windows Program Files & AppData install locations.
	localAppData := lookupEnv(opts, "LOCALAPPDATA")
	appData := lookupEnv(opts, "APPDATA")
	programFiles := lookupEnv(opts, "ProgramFiles")
	programFilesX86 := lookupEnv(opts, "ProgramFiles(x86)")
	if localAppData == "" && homeDir != "" {
		localAppData = filepath.Join(homeDir, "AppData", "Local")
	}
	if appData == "" && homeDir != "" {
		appData = filepath.Join(homeDir, "AppData", "Roaming")
	}

	candidateRoots := []string{
		filepath.Join(localAppData, "Programs"),
		localAppData,
		programFiles,
		programFilesX86,
	}
	for _, root := range candidateRoots {
		if root == "" {
			continue
		}
		if found := findAppInDirectory(target, root); found != "" {
			return found
		}
	}

	// 2. Check Windows Uninstall Registry keys (covers D:\ / custom drive installs in <5ms).
	if found := detectAppFromWindowsRegistry(target, opts); found != "" {
		return found
	}

	// 3. Check Roaming AppData folders (some Electron/WorkBuddy builds place hints there).
	if appData != "" {
		if found := findAppInDirectory(target, appData); found != "" {
			return found
		}
	}

	return ""
}

func detectAppFromWindowsRegistry(target Target, opts Options) string {
	type regRoot struct {
		hive uintptr
		path string
		sam  uint32
	}
	roots := []regRoot{
		{hive: hkeyCurrentUser, path: `Software\Microsoft\Windows\CurrentVersion\Uninstall`, sam: regKeyRead},
		{hive: hkeyLocalMachine, path: `Software\Microsoft\Windows\CurrentVersion\Uninstall`, sam: regKeyRead | regKeyWow6464},
		{hive: hkeyLocalMachine, path: `Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`, sam: regKeyRead},
	}

	keywords := targetAppKeywords(target)
	var fallbackMatch string

	for _, rr := range roots {
		subPtr, err := syscall.UTF16PtrFromString(rr.path)
		if err != nil {
			continue
		}
		var hKey uintptr
		ret, _, _ := procRegOpenKeyExW.Call(rr.hive, uintptr(unsafe.Pointer(subPtr)), 0, uintptr(rr.sam), uintptr(unsafe.Pointer(&hKey)))
		if ret != regSuccess || hKey == 0 {
			continue
		}

		for idx := uint32(0); ; idx++ {
			var nameBuf [256]uint16
			nameLen := uint32(len(nameBuf))
			enumRet, _, _ := procRegEnumKeyExW.Call(
				hKey,
				uintptr(idx),
				uintptr(unsafe.Pointer(&nameBuf[0])),
				uintptr(unsafe.Pointer(&nameLen)),
				0, 0, 0, 0,
			)
			if enumRet == regNoMoreItems {
				break
			}
			if enumRet != regSuccess || nameLen == 0 {
				continue
			}
			subName := syscall.UTF16ToString(nameBuf[:nameLen])
			childPtr, err := syscall.UTF16PtrFromString(subName)
			if err != nil {
				continue
			}
			var childKey uintptr
			cRet, _, _ := procRegOpenKeyExW.Call(hKey, uintptr(unsafe.Pointer(childPtr)), 0, uintptr(rr.sam), uintptr(unsafe.Pointer(&childKey)))
			if cRet != regSuccess || childKey == 0 {
				continue
			}

			displayName := regQueryString(childKey, "DisplayName", opts)
			installLoc := regQueryString(childKey, "InstallLocation", opts)
			displayIcon := regQueryString(childKey, "DisplayIcon", opts)
			uninstallStr := regQueryString(childKey, "UninstallString", opts)
			procRegCloseKey.Call(childKey)

			combined := strings.ToLower(displayName + " " + subName)
			matched := false
			for _, kw := range keywords {
				if strings.Contains(combined, kw) {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}

			exe := extractValidWindowsPathFromRegistry(target, installLoc, displayIcon, uninstallStr)
			if exe == "" {
				continue
			}
			if target == TargetWorkBuddy && isWorkBuddyIntlAppPath(exe) {
				procRegCloseKey.Call(hKey)
				return exe
			}
			if fallbackMatch == "" {
				fallbackMatch = exe
			}
		}
		procRegCloseKey.Call(hKey)
	}

	return fallbackMatch
}

func regQueryString(hKey uintptr, valueName string, opts Options) string {
	valPtr, err := syscall.UTF16PtrFromString(valueName)
	if err != nil {
		return ""
	}
	var valType uint32
	buf := make([]uint16, 1024)
	sizeBytes := uint32(len(buf) * 2)
	ret, _, _ := procRegQueryValueExW.Call(
		hKey,
		uintptr(unsafe.Pointer(valPtr)),
		0,
		uintptr(unsafe.Pointer(&valType)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&sizeBytes)),
	)
	if ret != regSuccess || sizeBytes < 2 {
		return ""
	}
	if valType != regTypeSZ && valType != regTypeExpandSZ {
		return ""
	}
	raw := strings.TrimSpace(syscall.UTF16ToString(buf[:sizeBytes/2]))
	if valType == regTypeExpandSZ {
		raw = expandWindowsPercentVars(raw, opts)
	}
	return raw
}

func expandWindowsPercentVars(s string, opts Options) string {
	var out strings.Builder
	for i := 0; i < len(s); {
		if s[i] == '%' {
			end := strings.IndexByte(s[i+1:], '%')
			if end > 0 {
				varName := s[i+1 : i+1+end]
				val := lookupEnv(opts, varName)
				if val != "" {
					out.WriteString(val)
					i = i + 2 + end
					continue
				}
			}
		}
		out.WriteByte(s[i])
		i++
	}
	return out.String()
}

func extractValidWindowsPathFromRegistry(target Target, installLoc, displayIcon, uninstallStr string) string {
	parseExec := func(raw string) string {
		s := strings.TrimSpace(raw)
		if s == "" {
			return ""
		}
		if s[0] == '"' {
			if end := strings.IndexByte(s[1:], '"'); end > 0 {
				s = s[1 : 1+end]
			}
		} else if idx := strings.IndexAny(s, ","); idx > 0 {
			s = strings.TrimSpace(s[:idx])
		} else if idx := strings.Index(strings.ToLower(s), ".exe"); idx > 0 {
			s = strings.TrimSpace(s[:idx+4])
		}
		s = filepath.Clean(s)
		if info, err := os.Stat(s); err == nil && !info.IsDir() {
			return s
		}
		return ""
	}

	if ico := parseExec(displayIcon); ico != "" && !strings.Contains(strings.ToLower(ico), "uninstall") {
		return ico
	}
	loc := cleanUserInputPath(installLoc)
	if loc != "" && isDir(loc) {
		if bin := findMatchingBinaryInDir(target, loc); bin != "" {
			return bin
		}
		return loc
	}
	if un := parseExec(uninstallStr); un != "" {
		dir := filepath.Dir(un)
		if bin := findMatchingBinaryInDir(target, dir); bin != "" {
			return bin
		}
		if isDir(dir) {
			return dir
		}
	}
	return ""
}

func runDeepOSScan(ctx context.Context, homeDir string, targets []Target, opts Options) map[Target]deepScanMatch {
	found := make(map[Target]deepScanMatch)
	drives := fixedWindowsDrives()
	if len(drives) == 0 {
		drives = []string{`C:\`}
	}

	var roots []string
	seen := make(map[string]bool)
	addRoot := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		key := strings.ToLower(clean)
		if seen[key] || !isDir(clean) {
			return
		}
		seen[key] = true
		roots = append(roots, clean)
	}

	if homeDir != "" {
		addRoot(homeDir)
	}
	for _, drive := range drives {
		for _, sub := range []string{"Program Files", "Program Files (x86)", "Programs", "Software", "Softwares", "Apps", "Tools", "WorkBuddy", "WorkBuddy AI"} {
			addRoot(filepath.Join(drive, sub))
		}
	}
	if len(roots) > 0 {
		walkBoundedDeepScan(ctx, roots, 4, targets, found)
	}

	// Also do a shallow top-level scan across all drives (depth 3) for custom root directories.
	walkBoundedDeepScan(ctx, drives, 3, targets, found)

	// Merge fast Registry hits if DeepScan was invoked.
	for _, t := range targets {
		if _, ok := found[t]; ok && found[t].AppPath != "" {
			continue
		}
		if regPath := detectAppFromWindowsRegistry(t, opts); regPath != "" {
			cur := found[t]
			cur.AppPath = regPath
			found[t] = cur
		}
	}

	return found
}

func fixedWindowsDrives() []string {
	buf := make([]uint16, 256)
	n, _, _ := procGetLogicalDriveStrings.Call(uintptr(len(buf)), uintptr(unsafe.Pointer(&buf[0])))
	if n == 0 || int(n) >= len(buf) {
		return nil
	}
	var drives []string
	start := 0
	for i := 0; i < int(n); i++ {
		if buf[i] != 0 {
			continue
		}
		if i > start {
			drive := syscall.UTF16ToString(buf[start:i])
			ptr, err := syscall.UTF16PtrFromString(drive)
			if err == nil {
				dt, _, _ := procGetDriveTypeW.Call(uintptr(unsafe.Pointer(ptr)))
				if uint32(dt) == driveFixed {
					drives = append(drives, drive)
				}
			}
		}
		start = i + 1
	}
	return drives
}
