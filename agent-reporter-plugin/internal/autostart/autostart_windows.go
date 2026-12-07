//go:build windows

package autostart

import (
	"fmt"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

const (
	hkeyCurrentUser   uintptr = 0x80000001
	keyQueryValue     uint32  = 0x0001
	keySetValue       uint32  = 0x0002
	regSZ             uint32  = 1
	errorSuccess      uintptr = 0
	errorFileNotFound uintptr = 2
)

var (
	advapi32         = syscall.NewLazyDLL("advapi32.dll")
	procRegOpenKeyEx = advapi32.NewProc("RegOpenKeyExW")
	procRegCreateKey = advapi32.NewProc("RegCreateKeyExW")
	procRegQueryVal  = advapi32.NewProc("RegQueryValueExW")
	procRegSetVal    = advapi32.NewProc("RegSetValueExW")
	procRegDeleteVal = advapi32.NewProc("RegDeleteValueW")
	procRegCloseKey  = advapi32.NewProc("RegCloseKey")
)

func isEnabled(_ string) bool {
	subKey, err := syscall.UTF16PtrFromString(windowsRunKeyPath)
	if err != nil {
		return false
	}
	valName, err := syscall.UTF16PtrFromString(WindowsRunValueName)
	if err != nil {
		return false
	}

	var hKey uintptr
	r1, _, _ := procRegOpenKeyEx.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKey)),
		0,
		uintptr(keyQueryValue),
		uintptr(unsafe.Pointer(&hKey)),
	)
	if r1 != errorSuccess {
		return false
	}
	defer procRegCloseKey.Call(hKey)

	var typ uint32
	var cbData uint32
	r1, _, _ = procRegQueryVal.Call(
		hKey,
		uintptr(unsafe.Pointer(valName)),
		0,
		uintptr(unsafe.Pointer(&typ)),
		0,
		uintptr(unsafe.Pointer(&cbData)),
	)
	return r1 == errorSuccess && cbData > 2
}

func setEnabled(_ string, launchCommand string, args []string, enable bool) error {
	subKey, err := syscall.UTF16PtrFromString(windowsRunKeyPath)
	if err != nil {
		return err
	}
	valName, err := syscall.UTF16PtrFromString(WindowsRunValueName)
	if err != nil {
		return err
	}

	if !enable {
		var hKey uintptr
		r1, _, _ := procRegOpenKeyEx.Call(
			hkeyCurrentUser,
			uintptr(unsafe.Pointer(subKey)),
			0,
			uintptr(keySetValue),
			uintptr(unsafe.Pointer(&hKey)),
		)
		if r1 == errorFileNotFound {
			return nil
		}
		if r1 != errorSuccess {
			return fmt.Errorf("RegOpenKeyExW failed with code %d", r1)
		}
		defer procRegCloseKey.Call(hKey)

		r1, _, _ = procRegDeleteVal.Call(
			hKey,
			uintptr(unsafe.Pointer(valName)),
		)
		if r1 != errorSuccess && r1 != errorFileNotFound {
			return fmt.Errorf("RegDeleteValueW failed with code %d", r1)
		}
		return nil
	}

	var hKey uintptr
	var disposition uint32
	r1, _, _ := procRegCreateKey.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKey)),
		0,
		0,
		0,
		uintptr(keySetValue),
		0,
		uintptr(unsafe.Pointer(&hKey)),
		uintptr(unsafe.Pointer(&disposition)),
	)
	if r1 != errorSuccess {
		return fmt.Errorf("RegCreateKeyExW failed with code %d", r1)
	}
	defer procRegCloseKey.Call(hKey)

	cmd := FormatWindowsCommand(launchCommand, args)
	utf16Val := utf16.Encode([]rune(cmd + "\x00"))
	cbData := uint32(len(utf16Val) * 2)
	r1, _, _ = procRegSetVal.Call(
		hKey,
		uintptr(unsafe.Pointer(valName)),
		0,
		uintptr(regSZ),
		uintptr(unsafe.Pointer(&utf16Val[0])),
		uintptr(cbData),
	)
	if r1 != errorSuccess {
		return fmt.Errorf("RegSetValueExW failed with code %d", r1)
	}
	return nil
}
