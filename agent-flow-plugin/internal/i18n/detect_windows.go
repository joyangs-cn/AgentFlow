//go:build windows

package i18n

import (
	"syscall"
	"unsafe"
)

const localeNameMaxLength = 85

func detectOSLang() string {
	kernel32 := syscall.NewLazyDLL("kernel32.dll")

	getLocaleName := kernel32.NewProc("GetUserDefaultLocaleName")
	if err := getLocaleName.Find(); err == nil {
		var buf [localeNameMaxLength]uint16
		r1, _, _ := getLocaleName.Call(
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
		)
		if r1 > 0 {
			name := syscall.UTF16ToString(buf[:r1])
			if lang := Normalize(name); lang != "" {
				return lang
			}
		}
	}

	getUILang := kernel32.NewProc("GetUserDefaultUILanguage")
	if err := getUILang.Find(); err == nil {
		r1, _, _ := getUILang.Call()
		if lang := windowsPrimaryLangToCode(uint16(r1) & 0x3ff); lang != "" {
			return lang
		}
	}

	return ""
}

func windowsPrimaryLangToCode(primary uint16) string {
	switch primary {
	case 0x04: // LANG_CHINESE
		return LangZH
	case 0x09: // LANG_ENGLISH
		return LangEN
	default:
		return ""
	}
}
