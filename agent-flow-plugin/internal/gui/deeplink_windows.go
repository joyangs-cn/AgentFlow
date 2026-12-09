//go:build windows

package gui

import (
	"fmt"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

const (
	dlHKeyCurrentUser uintptr = 0x80000001
	dlKeySetValue     uint32  = 0x0002
	dlRegSZ           uint32  = 1
	dlErrorSuccess    uintptr = 0
)

var (
	dlAdvapi32         = syscall.NewLazyDLL("advapi32.dll")
	dlProcRegCreateKey = dlAdvapi32.NewProc("RegCreateKeyExW")
	dlProcRegSetVal    = dlAdvapi32.NewProc("RegSetValueExW")
	dlProcRegCloseKey  = dlAdvapi32.NewProc("RegCloseKey")
)

func setHKCUDefaultString(subKey, valueName, value string) error {
	subKeyPtr, err := syscall.UTF16PtrFromString(subKey)
	if err != nil {
		return err
	}
	var valNamePtr uintptr
	if valueName != "" {
		p, err := syscall.UTF16PtrFromString(valueName)
		if err != nil {
			return err
		}
		valNamePtr = uintptr(unsafe.Pointer(p))
	}

	var hKey uintptr
	var disposition uint32
	r1, _, _ := dlProcRegCreateKey.Call(
		dlHKeyCurrentUser,
		uintptr(unsafe.Pointer(subKeyPtr)),
		0,
		0,
		0,
		uintptr(dlKeySetValue),
		0,
		uintptr(unsafe.Pointer(&hKey)),
		uintptr(unsafe.Pointer(&disposition)),
	)
	if r1 != dlErrorSuccess {
		return fmt.Errorf("RegCreateKeyExW(%s) failed: %d", subKey, r1)
	}
	defer dlProcRegCloseKey.Call(hKey)

	utf16Val := utf16.Encode([]rune(value + "\x00"))
	cbData := uint32(len(utf16Val) * 2)
	r1, _, _ = dlProcRegSetVal.Call(
		hKey,
		valNamePtr,
		0,
		uintptr(dlRegSZ),
		uintptr(unsafe.Pointer(&utf16Val[0])),
		uintptr(cbData),
	)
	if r1 != dlErrorSuccess {
		return fmt.Errorf("RegSetValueExW(%s) failed: %d", subKey, r1)
	}
	return nil
}

// registerDeepLinkProtocol registers HKCU\Software\Classes\agentflow so browser redirects
// to agentflow://... invoke the desktop client cleanly without requiring admin privileges.
func registerDeepLinkProtocol(exePath string) error {
	trimmed := strings.TrimSpace(exePath)
	if trimmed == "" {
		return nil
	}
	if err := setHKCUDefaultString(`Software\Classes\agentflow`, "", "URL:AgentFlow Protocol"); err != nil {
		return err
	}
	if err := setHKCUDefaultString(`Software\Classes\agentflow`, "URL Protocol", ""); err != nil {
		return err
	}
	cmdLine := fmt.Sprintf(`"%s" --open-url "%%1"`, trimmed)
	return setHKCUDefaultString(`Software\Classes\agentflow\shell\open\command`, "", cmdLine)
}
