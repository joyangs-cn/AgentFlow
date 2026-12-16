//go:build windows

package tray

import (
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"modelreporter/agent-flow/internal/i18n"
)

const (
	consentPopupLogicalWidth  = 380
	consentPopupLogicalHeight = 244
	spiGetWorkArea            = 0x0030
	swMaximize                = 3
	swShow                    = 5
	swRestore                 = 9
	swpNoZOrder               = 0x0004
	swpNoActivate             = 0x0010
	swpShowWindow             = 0x0040
	monitorDefaultToNearest   = 0x00000002
	asfwAny                   = ^uintptr(0)

	wmNull           = 0x0000
	wmDestroy        = 0x0002
	wmCommand        = 0x0111
	wmTimer          = 0x0113
	wmUser           = 0x0400
	wmApp            = 0x8000
	wmTrayCallback   = wmApp + 1
	wmAppUpdateState = wmApp + 2
	wmAppBalloon     = wmApp + 3
	wmAppQuit        = wmApp + 4

	trayRetryTimerID  = 1
	trayRetryMax      = 15
	idiApplication    = 32512
	winCreateNoWindow = 0x08000000

	wmLButtonUp        = 0x0202
	wmLButtonDblClk    = 0x0203
	wmRButtonUp        = 0x0205
	wmContextMenu      = 0x007B
	ninBalloonUserClick = wmUser + 5

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010

	niifInfo = 0x00000001

	mfString = 0x00000000

	tpmLeftAlign   = 0x0000
	tpmRightButton = 0x0002
	tpmBottomAlign = 0x0020

	biBitfields  = 3
	dibRGBColors = 0
	lcsSRGB      = 0x73524742

	cmdOpenMain = 1001
	cmdQuit     = 1010
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	shell32  = syscall.NewLazyDLL("shell32.dll")
	gdi32    = syscall.NewLazyDLL("gdi32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procRegisterClassExW      = user32.NewProc("RegisterClassExW")
	procCreateWindowExW       = user32.NewProc("CreateWindowExW")
	procDestroyWindow         = user32.NewProc("DestroyWindow")
	procDefWindowProcW        = user32.NewProc("DefWindowProcW")
	procGetMessageW           = user32.NewProc("GetMessageW")
	procTranslateMessage      = user32.NewProc("TranslateMessage")
	procDispatchMessageW      = user32.NewProc("DispatchMessageW")
	procPostMessageW          = user32.NewProc("PostMessageW")
	procPostQuitMessage       = user32.NewProc("PostQuitMessage")
	procRegisterWindowMessage = user32.NewProc("RegisterWindowMessageW")
	procCreatePopupMenu       = user32.NewProc("CreatePopupMenu")
	procAppendMenuW           = user32.NewProc("AppendMenuW")
	procDestroyMenu           = user32.NewProc("DestroyMenu")
	procTrackPopupMenu        = user32.NewProc("TrackPopupMenu")
	procSetForegroundWindow   = user32.NewProc("SetForegroundWindow")
	procGetCursorPos          = user32.NewProc("GetCursorPos")
	procGetDC                 = user32.NewProc("GetDC")
	procReleaseDC             = user32.NewProc("ReleaseDC")
	procCreateIconIndirect    = user32.NewProc("CreateIconIndirect")
	procDestroyIcon           = user32.NewProc("DestroyIcon")
	procLoadIconW             = user32.NewProc("LoadIconW")
	procSetTimer              = user32.NewProc("SetTimer")
	procKillTimer             = user32.NewProc("KillTimer")
	procSystemParametersInfoW       = user32.NewProc("SystemParametersInfoW")
	procSetWindowPos                = user32.NewProc("SetWindowPos")
	procGetWindowRect               = user32.NewProc("GetWindowRect")
	procShowWindow                  = user32.NewProc("ShowWindow")
	procIsIconic                    = user32.NewProc("IsIconic")
	procIsZoomed                    = user32.NewProc("IsZoomed")
	procIsWindow                    = user32.NewProc("IsWindow")
	procBringWindowToTop            = user32.NewProc("BringWindowToTop")
	procAllowSetForegroundWindow    = user32.NewProc("AllowSetForegroundWindow")
	procMonitorFromPoint            = user32.NewProc("MonitorFromPoint")
	procGetMonitorInfoW             = user32.NewProc("GetMonitorInfoW")
	procGetDpiForSystem             = user32.NewProc("GetDpiForSystem")
	procSetProcessDpiAwarenessCtx   = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware          = user32.NewProc("SetProcessDPIAware")
	procEnumWindows                 = user32.NewProc("EnumWindows")
	procGetWindowTextW              = user32.NewProc("GetWindowTextW")
	procIsWindowVisible             = user32.NewProc("IsWindowVisible")
	procGetDpiForWindow             = user32.NewProc("GetDpiForWindow")

	procShellNotifyIconW = shell32.NewProc("Shell_NotifyIconW")

	procCreateDIBSection = gdi32.NewProc("CreateDIBSection")
	procCreateBitmap     = gdi32.NewProc("CreateBitmap")
	procDeleteObject     = gdi32.NewProc("DeleteObject")

	procGetModuleHandleW = kernel32.NewProc("GetModuleHandleW")
)

type wndClassExW struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     uintptr
	HIcon         uintptr
	HCursor       uintptr
	HbrBackground uintptr
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       uintptr
}

type point struct {
	X int32
	Y int32
}

type msg struct {
	HWnd     uintptr
	Message  uint32
	WParam   uintptr
	LParam   uintptr
	Time     uint32
	Pt       point
	LPrivate uint32
}

type notifyIconDataW struct {
	CbSize           uint32
	HWnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         [16]byte
	HBalloonIcon     uintptr
}

type bitmapV5Header struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
	RedMask       uint32
	GreenMask     uint32
	BlueMask      uint32
	AlphaMask     uint32
	CSType        uint32
	Endpoints     [9]int32
	GammaRed      uint32
	GammaGreen    uint32
	GammaBlue     uint32
	Intent        uint32
	ProfileData   uint32
	ProfileSize   uint32
	Reserved      uint32
}

type iconInfo struct {
	FIcon    uint32
	XHotspot uint32
	YHotspot uint32
	HbmMask  uintptr
	HbmColor uintptr
}

type monitorInfo struct {
	CbSize    uint32
	RcMonitor WindowRect
	RcWork    WindowRect
	DwFlags   uint32
}

var (
	dpiAwareOnce      sync.Once
	winCreateMu       sync.Mutex
	winCtrlMu         sync.RWMutex
	winControllers    = make(map[uintptr]*windowsController)
	pendingCtrl       *windowsController
	wndProcPtr        = syscall.NewCallback(winWndProc)
	findConsentMu     sync.Mutex
	findConsentTarget uintptr
	findConsentProc   = syscall.NewCallback(enumConsentWindowCallback)
	findMainMu        sync.Mutex
	findMainTarget    uintptr
	findMainExclude   uintptr
	findMainProc      = syscall.NewCallback(enumMainWindowCallback)
	taskbarCreatedID  uint32
)

type balloonPayload struct {
	title string
	body  string
}

type windowsController struct {
	localURL   string
	localToken string
	cb         Callbacks

	mu              sync.Mutex
	state           State
	hwnd            uintptr
	hIcon           uintptr
	ownsIcon        bool
	peIcon          uintptr
	iconAdded       bool
	retryCount      int
	pendingBalloon  *balloonPayload
	lastConsentKey  string
	stopped         bool
	lastMainBounds  *WindowBounds
	trackedMainHWND uintptr
	mainLaunchAt    time.Time
	mainLaunchSeq   uint64
}

func newController(localURL, localToken string, cb Callbacks) Controller {
	return &windowsController{
		localURL:   localURL,
		localToken: localToken,
		cb:         cb,
	}
}

func (c *windowsController) Run(ctx context.Context) error {
	ensureDPIAwareness()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hInstance, _, _ := procGetModuleHandleW.Call(0)
	className, err := syscall.UTF16PtrFromString("ModelReporterTrayWindowClass")
	if err != nil {
		return err
	}
	winTitle, err := syscall.UTF16PtrFromString("AgentFlowTray")
	if err != nil {
		return err
	}

	if taskbarCreatedID == 0 {
		msgName, _ := syscall.UTF16PtrFromString("TaskbarCreated")
		id, _, _ := procRegisterWindowMessage.Call(uintptr(unsafe.Pointer(msgName)))
		taskbarCreatedID = uint32(id)
	}

	peIcon, _, _ := procLoadIconW.Call(hInstance, 1)
	if peIcon == 0 {
		peIcon, _, _ = procLoadIconW.Call(0, idiApplication)
	}
	wc := wndClassExW{
		CbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		LpfnWndProc:   wndProcPtr,
		HInstance:     hInstance,
		HIcon:         peIcon,
		LpszClassName: className,
		HIconSm:       peIcon,
	}
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	// Serialize CreateWindowExW calls with winCreateMu while keeping winCtrlMu
	// unlocked during the syscall, because CreateWindowExW synchronously calls
	// winWndProc (which takes winCtrlMu.RLock) on the same OS thread.
	winCreateMu.Lock()
	winCtrlMu.Lock()
	pendingCtrl = c
	winCtrlMu.Unlock()

	hwnd, _, callErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(winTitle)),
		0,
		0, 0, 0, 0,
		0, 0, hInstance, 0,
	)

	winCtrlMu.Lock()
	pendingCtrl = nil
	if hwnd != 0 {
		winControllers[hwnd] = c
	}
	winCtrlMu.Unlock()
	winCreateMu.Unlock()

	if hwnd == 0 {
		return fmt.Errorf("CreateWindowExW failed: %v", callErr)
	}

	c.mu.Lock()
	c.hwnd = hwnd
	c.peIcon = peIcon
	c.iconAdded = false
	c.retryCount = 0
	c.stopped = false
	st := c.state
	c.mu.Unlock()

	hIcon, owns := c.createOrFallbackIcon(st)
	c.mu.Lock()
	c.hIcon = hIcon
	c.ownsIcon = owns
	c.mu.Unlock()

	if !c.addOrModifyTrayIcon(nimAdd, st, hIcon) {
		procSetTimer.Call(hwnd, trayRetryTimerID, 2000, 0)
	}

	stopDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			procPostMessageW.Call(hwnd, wmAppQuit, 0, 0)
		case <-stopDone:
		}
	}()

	var m msg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}

	close(stopDone)
	c.cleanupTrayIcon(hwnd)

	winCtrlMu.Lock()
	delete(winControllers, hwnd)
	winCtrlMu.Unlock()

	return nil
}

func (c *windowsController) UpdateState(st State) {
	c.mu.Lock()
	c.state = st
	hwnd := c.hwnd
	stopped := c.stopped
	c.mu.Unlock()

	if hwnd != 0 && !stopped {
		procPostMessageW.Call(hwnd, wmAppUpdateState, 0, 0)
	}
}

func (c *windowsController) PopupConsent(sessionKey, title, projectPath string) {
	ensureDPIAwareness()
	body := strings.TrimSpace(title)
	if projectPath != "" {
		if body != "" {
			body += " · " + filepath.Base(projectPath)
		} else {
			body = filepath.Base(projectPath)
		}
	}
	if body == "" {
		body = i18n.Pick("检测到新的本地 AI 会话，点击确认是否同步", "New local AI session waiting for upload consent")
	}

	c.mu.Lock()
	c.lastConsentKey = sessionKey
	c.pendingBalloon = &balloonPayload{
		title: ConsentWindowTitle(),
		body:  body,
	}
	hwnd := c.hwnd
	stopped := c.stopped
	c.mu.Unlock()

	if existing := findConsentWindow(); existing != 0 {
		snapConsentHWNDToBottomRight(existing)
		return
	}

	if hwnd != 0 && !stopped && findWindowsAppBrowser() == "" {
		procPostMessageW.Call(hwnd, wmAppBalloon, 0, 0)
	}

	consentURL := buildConsentURL(c.localURL, c.localToken, sessionKey)
	if consentURL != "" {
		_ = c.OpenAppWindow(consentURL, consentPopupLogicalWidth, consentPopupLogicalHeight, true)
		go func() {
			for i := 0; i < 45; i++ {
				if h := findConsentWindow(); h != 0 {
					snapConsentHWNDToBottomRight(h)
					time.Sleep(150 * time.Millisecond)
					snapConsentHWNDToBottomRight(h)
					return
				}
				time.Sleep(60 * time.Millisecond)
			}
		}()
	}
}

func enumConsentWindowCallback(hwnd, lParam uintptr) uintptr {
	vis, _, _ := procIsWindowVisible.Call(hwnd)
	if vis == 0 {
		return 1
	}
	var buf [256]uint16
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return 1
	}
	title := syscall.UTF16ToString(buf[:n])
	if isConsentWindowTitle(title) {
		findConsentTarget = hwnd
		return 0
	}
	return 1
}

func findConsentWindow() uintptr {
	findConsentMu.Lock()
	defer findConsentMu.Unlock()
	findConsentTarget = 0
	procEnumWindows.Call(findConsentProc, 0)
	return findConsentTarget
}

func ensureDPIAwareness() {
	dpiAwareOnce.Do(func() {
		// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
		if procSetProcessDpiAwarenessCtx.Find() == nil {
			if ret, _, _ := procSetProcessDpiAwarenessCtx.Call(^uintptr(3)); ret != 0 {
				return
			}
		}
		if procSetProcessDPIAware.Find() == nil {
			_, _, _ = procSetProcessDPIAware.Call()
		}
	})
}

func primaryWorkArea() (WindowRect, bool) {
	var rc WindowRect
	ret, _, _ := procSystemParametersInfoW.Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&rc)), 0)
	if ret == 0 || rc.Right <= rc.Left || rc.Bottom <= rc.Top {
		return rc, false
	}
	return rc, true
}

func primaryMonitorDPI() int32 {
	if procGetDpiForSystem.Find() == nil {
		dpi, _, _ := procGetDpiForSystem.Call()
		return clampDPI(int32(dpi))
	}
	return 96
}

func monitorWorkAreaForPoint(x, y int32) (WindowRect, bool) {
	if procMonitorFromPoint.Find() == nil && procGetMonitorInfoW.Find() == nil {
		// Win32 MonitorFromPoint takes POINT by value packed into one 64-bit register on amd64.
		packedPt := uintptr(uint32(x)) | (uintptr(uint32(y)) << 32)
		hMon, _, _ := procMonitorFromPoint.Call(packedPt, monitorDefaultToNearest)
		if hMon != 0 {
			var mi monitorInfo
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			ret, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi)))
			if ret != 0 && mi.RcWork.Right > mi.RcWork.Left && mi.RcWork.Bottom > mi.RcWork.Top {
				return mi.RcWork, true
			}
		}
	}
	return primaryWorkArea()
}

func windowDPI(hwnd uintptr) int32 {
	if hwnd != 0 && procGetDpiForWindow.Find() == nil {
		dpi, _, _ := procGetDpiForWindow.Call(hwnd)
		if dpi >= 96 && dpi <= 480 {
			return int32(dpi)
		}
	}
	return primaryMonitorDPI()
}

func windowTitleText(hwnd uintptr) string {
	var buf [256]uint16
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func enumMainWindowCallback(hwnd, lParam uintptr) uintptr {
	if hwnd == 0 || hwnd == findMainExclude {
		return 1
	}
	vis, _, _ := procIsWindowVisible.Call(hwnd)
	if vis == 0 {
		return 1
	}
	if isMainWindowTitle(windowTitleText(hwnd)) {
		findMainTarget = hwnd
		return 0
	}
	return 1
}

func findMainWindow(excludeHWND uintptr) uintptr {
	findMainMu.Lock()
	defer findMainMu.Unlock()
	findMainTarget = 0
	findMainExclude = excludeHWND
	procEnumWindows.Call(findMainProc, 0)
	return findMainTarget
}

func focusExistingMainWindow(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	procAllowSetForegroundWindow.Call(asfwAny)
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	} else {
		procShowWindow.Call(hwnd, swShow)
	}
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
}

func applyMainWindowBounds(hwnd uintptr, b WindowBounds) {
	if hwnd == 0 {
		return
	}
	iconic, _, _ := procIsIconic.Call(hwnd)
	zoomed, _, _ := procIsZoomed.Call(hwnd)
	if iconic != 0 || (zoomed != 0 && !b.Maximized) {
		procShowWindow.Call(hwnd, swRestore)
	}
	procSetWindowPos.Call(
		hwnd,
		0,
		uintptr(int32(b.X)),
		uintptr(int32(b.Y)),
		uintptr(int32(b.Width)),
		uintptr(int32(b.Height)),
		swpNoZOrder|swpShowWindow,
	)
	if b.Maximized {
		procShowWindow.Call(hwnd, swMaximize)
	}
	procAllowSetForegroundWindow.Call(asfwAny)
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func snapConsentHWNDToBottomRight(hwnd uintptr) bool {
	if hwnd == 0 {
		return false
	}
	rc, ok := primaryWorkArea()
	if !ok {
		return false
	}
	dpi := windowDPI(hwnd)
	w := consentPopupLogicalWidth * dpi / 96
	h := consentPopupLogicalHeight * dpi / 96
	margin := int32(16) * dpi / 96
	x := rc.Right - w - margin
	if x < rc.Left {
		x = rc.Left
	}
	y := rc.Bottom - h - margin
	if y < rc.Top {
		y = rc.Top
	}
	hwndTopMost := ^uintptr(0)
	ret, _, _ := procSetWindowPos.Call(
		hwnd,
		hwndTopMost,
		uintptr(x),
		uintptr(y),
		uintptr(w),
		uintptr(h),
		swpNoActivate|swpShowWindow,
	)
	return ret != 0
}

func (c *windowsController) resolveMainWindowBounds(logicalW, logicalH int) (WindowBounds, bool) {
	c.mu.Lock()
	var saved *WindowBounds
	if c.lastMainBounds != nil {
		cp := *c.lastMainBounds
		saved = &cp
	}
	c.mu.Unlock()

	if saved == nil {
		if diskBounds, ok := loadWindowBounds(windowStatePath()); ok {
			saved = &diskBounds
		}
	}

	if saved != nil {
		cx := int32(saved.X + saved.Width/2)
		cy := int32(saved.Y + saved.Height/2)
		wa, _ := monitorWorkAreaForPoint(cx, cy)
		if sanitized, ok := sanitizeSavedWindowBounds(*saved, wa, primaryMonitorDPI()); ok {
			return sanitized, true
		}
	}

	wa, _ := primaryWorkArea()
	return defaultMainWindowBounds(wa, primaryMonitorDPI(), logicalW, logicalH), false
}

func (c *windowsController) ensureTrackingMainWindow(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	c.mu.Lock()
	if c.stopped || c.trackedMainHWND == hwnd {
		c.mu.Unlock()
		return
	}
	c.trackedMainHWND = hwnd
	c.mu.Unlock()

	go func() {
		defer func() {
			c.mu.Lock()
			if c.trackedMainHWND == hwnd {
				c.trackedMainHWND = 0
			}
			c.mu.Unlock()
		}()

		var latest WindowBounds
		var hasLatest bool
		var lastChanged time.Time
		dirty := false
		statePath := windowStatePath()

		ticker := time.NewTicker(500 * time.Millisecond)
		defer ticker.Stop()

		for range ticker.C {
			c.mu.Lock()
			stopped := c.stopped
			c.mu.Unlock()

			isWin, _, _ := procIsWindow.Call(hwnd)
			if stopped || isWin == 0 || !isMainWindowTitle(windowTitleText(hwnd)) {
				if dirty && hasLatest {
					_ = saveWindowBounds(statePath, latest)
				}
				return
			}

			if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
				continue
			}

			var cur WindowBounds
			if zoomed, _, _ := procIsZoomed.Call(hwnd); zoomed != 0 {
				if hasLatest {
					cur = latest
					cur.Maximized = true
				} else {
					b, _ := c.resolveMainWindowBounds(defaultMainLogicalWidth, defaultMainLogicalHeight)
					b.Maximized = true
					cur = b
				}
			} else {
				var rc WindowRect
				ret, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
				if ret == 0 {
					continue
				}
				w := int(rc.Right - rc.Left)
				h := int(rc.Bottom - rc.Top)
				dpi := windowDPI(hwnd)
				minW := minMainLogicalWidth * int(dpi) / 96
				minH := minMainLogicalHeight * int(dpi) / 96
				if w < minW || h < minH {
					continue
				}
				cur = WindowBounds{
					X:         int(rc.Left),
					Y:         int(rc.Top),
					Width:     w,
					Height:    h,
					Maximized: false,
				}
			}

			if !hasLatest || cur != latest {
				latest = cur
				hasLatest = true
				dirty = true
				lastChanged = time.Now()
				cp := cur
				c.mu.Lock()
				c.lastMainBounds = &cp
				c.mu.Unlock()
			} else if dirty && time.Since(lastChanged) >= time.Second {
				_ = saveWindowBounds(statePath, latest)
				dirty = false
			}
		}
	}()
}

func (c *windowsController) OpenAppWindow(targetURL string, width, height int, floating bool) error {
	ensureDPIAwareness()
	validURL, err := validateAppURL(targetURL)
	if err != nil {
		return err
	}
	if width <= 0 {
		width = defaultMainLogicalWidth
	}
	if height <= 0 {
		height = defaultMainLogicalHeight
	}

	if !floating {
		c.mu.Lock()
		trayHWND := c.hwnd
		c.mu.Unlock()

		if existing := findMainWindow(trayHWND); existing != 0 {
			focusExistingMainWindow(existing)
			c.ensureTrackingMainWindow(existing)
			return nil
		}

		c.mu.Lock()
		if time.Since(c.mainLaunchAt) < 800*time.Millisecond {
			c.mu.Unlock()
			return nil
		}
		c.mainLaunchAt = time.Now()
		c.mainLaunchSeq++
		seq := c.mainLaunchSeq
		c.mu.Unlock()

		targetBounds, fromSaved := c.resolveMainWindowBounds(width, height)
		dpi := primaryMonitorDPI()
		dipW := targetBounds.Width * 96 / int(dpi)
		dipH := targetBounds.Height * 96 / int(dpi)
		dipX := targetBounds.X * 96 / int(dpi)
		dipY := targetBounds.Y * 96 / int(dpi)

		if browser := findWindowsAppBrowser(); browser != "" {
			args := []string{
				"--app=" + validURL,
				fmt.Sprintf("--window-size=%d,%d", dipW, dipH),
				fmt.Sprintf("--window-position=%d,%d", dipX, dipY),
				"--new-window",
			}
			cmd := exec.Command(browser, args...)
			if err := cmd.Start(); err == nil {
				go func() { _ = cmd.Wait() }()
				go func() {
					for i := 0; i < 75; i++ {
						c.mu.Lock()
						stopped := c.stopped
						curSeq := c.mainLaunchSeq
						c.mu.Unlock()
						if stopped || curSeq != seq {
							return
						}
						if hwnd := findMainWindow(trayHWND); hwnd != 0 {
							time.Sleep(60 * time.Millisecond)
							bounds := targetBounds
							if !fromSaved {
								winDPI := windowDPI(hwnd)
								wa, _ := monitorWorkAreaForPoint(int32(bounds.X+bounds.Width/2), int32(bounds.Y+bounds.Height/2))
								bounds = defaultMainWindowBounds(wa, winDPI, width, height)
							}
							applyMainWindowBounds(hwnd, bounds)
							time.Sleep(220 * time.Millisecond)
							if !bounds.Maximized {
								var rc WindowRect
								if ret, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc))); ret != 0 {
									curW := int(rc.Right - rc.Left)
									curH := int(rc.Bottom - rc.Top)
									if absInt(curW-bounds.Width) > 20 || absInt(curH-bounds.Height) > 20 {
										applyMainWindowBounds(hwnd, bounds)
									}
								}
							}
							time.Sleep(250 * time.Millisecond)
							c.ensureTrackingMainWindow(hwnd)
							return
						}
						time.Sleep(60 * time.Millisecond)
					}
				}()
				return nil
			}
		}

		cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", validURL)
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: winCreateNoWindow}
		if err := cmd.Start(); err != nil {
			return err
		}
		go func() { _ = cmd.Wait() }()
		return nil
	}

	if browser := findWindowsAppBrowser(); browser != "" {
		dpi := primaryMonitorDPI()
		physW := int32(width) * dpi / 96
		physH := int32(height) * dpi / 96
		margin := int32(16) * dpi / 96
		posX, posY := int32(80), int32(80)
		if rc, ok := primaryWorkArea(); ok {
			posX = rc.Right - physW - margin
			if posX < rc.Left {
				posX = rc.Left
			}
			posY = rc.Bottom - physH - margin
			if posY < rc.Top {
				posY = rc.Top
			}
		}
		dipX := int(posX) * 96 / int(dpi)
		dipY := int(posY) * 96 / int(dpi)
		args := []string{
			"--app=" + validURL,
			fmt.Sprintf("--window-size=%d,%d", width, height),
			fmt.Sprintf("--window-position=%d,%d", dipX, dipY),
			"--new-window",
		}
		cmd := exec.Command(browser, args...)
		if err := cmd.Start(); err == nil {
			go func() { _ = cmd.Wait() }()
			return nil
		}
	}

	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", validURL)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: winCreateNoWindow}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func findWindowsAppBrowser() string {
	candidates := []string{}
	if p, err := exec.LookPath("msedge.exe"); err == nil {
		candidates = append(candidates, p)
	}
	if p, err := exec.LookPath("chrome.exe"); err == nil {
		candidates = append(candidates, p)
	}

	envRoots := []string{
		os.Getenv("ProgramFiles(x86)"),
		os.Getenv("ProgramFiles"),
		os.Getenv("LocalAppData"),
	}
	relPaths := []string{
		filepath.Join("Microsoft", "Edge", "Application", "msedge.exe"),
		filepath.Join("Google", "Chrome", "Application", "chrome.exe"),
	}
	for _, root := range envRoots {
		if strings.TrimSpace(root) == "" {
			continue
		}
		for _, rel := range relPaths {
			candidates = append(candidates, filepath.Join(root, rel))
		}
	}

	for _, c := range candidates {
		if c == "" {
			continue
		}
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}

func (c *windowsController) createOrFallbackIcon(st State) (uintptr, bool) {
	if hIcon := createTrayIcon(st); hIcon != 0 {
		return hIcon, true
	}
	c.mu.Lock()
	fallback := c.peIcon
	c.mu.Unlock()
	return fallback, false
}

func (c *windowsController) addOrModifyTrayIcon(op uint32, st State, hIcon uintptr) bool {
	c.mu.Lock()
	hwnd := c.hwnd
	alreadyAdded := c.iconAdded
	c.mu.Unlock()
	if hwnd == 0 {
		return false
	}

	effectiveOp := op
	if effectiveOp == nimModify && !alreadyAdded {
		effectiveOp = nimAdd
	}

	nid := notifyIconDataW{
		CbSize:           uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:             hwnd,
		UID:              1,
		UFlags:           nifMessage | nifIcon | nifTip,
		UCallbackMessage: wmTrayCallback,
		HIcon:            hIcon,
	}
	copyUTF16(nid.SzTip[:], formatTrayTooltip(st))
	ret, _, _ := procShellNotifyIconW.Call(uintptr(effectiveOp), uintptr(unsafe.Pointer(&nid)))
	if ret == 0 && effectiveOp == nimModify {
		effectiveOp = nimAdd
		ret, _, _ = procShellNotifyIconW.Call(uintptr(effectiveOp), uintptr(unsafe.Pointer(&nid)))
	}
	if ret != 0 && effectiveOp == nimAdd {
		c.mu.Lock()
		c.iconAdded = true
		c.mu.Unlock()
	}
	return ret != 0
}

func (c *windowsController) showBalloon(title, body string) {
	c.mu.Lock()
	hwnd := c.hwnd
	hIcon := c.hIcon
	st := c.state
	c.mu.Unlock()
	if hwnd == 0 {
		return
	}
	nid := notifyIconDataW{
		CbSize:           uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:             hwnd,
		UID:              1,
		UFlags:           nifMessage | nifIcon | nifTip | nifInfo,
		UCallbackMessage: wmTrayCallback,
		HIcon:            hIcon,
		DwInfoFlags:      niifInfo,
		UVersion:         8000,
	}
	copyUTF16(nid.SzTip[:], formatTrayTooltip(st))
	copyUTF16(nid.SzInfoTitle[:], title)
	copyUTF16(nid.SzInfo[:], body)
	procShellNotifyIconW.Call(uintptr(nimModify), uintptr(unsafe.Pointer(&nid)))
}

func (c *windowsController) cleanupTrayIcon(hwnd uintptr) {
	c.mu.Lock()
	c.stopped = true
	c.iconAdded = false
	hIcon := c.hIcon
	owns := c.ownsIcon
	c.hIcon = 0
	c.ownsIcon = false
	c.mu.Unlock()

	nid := notifyIconDataW{
		CbSize: uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:   hwnd,
		UID:    1,
	}
	procShellNotifyIconW.Call(uintptr(nimDelete), uintptr(unsafe.Pointer(&nid)))
	if owns && hIcon != 0 {
		procDestroyIcon.Call(hIcon)
	}
}

func (c *windowsController) showContextMenu(hwnd uintptr) {
	hMenu, _, _ := procCreatePopupMenu.Call()
	if hMenu == 0 {
		return
	}
	defer procDestroyMenu.Call(hMenu)

	c.mu.Lock()
	lang := c.state.Language
	c.mu.Unlock()
	en := isEnglishState(lang)
	openLabel := "打开控制台"
	quitLabel := "退出"
	if en {
		openLabel = "Open Control Center"
		quitLabel = "Quit"
	}
	appendMenuString(hMenu, 0, cmdOpenMain, openLabel)
	appendMenuString(hMenu, 0, cmdQuit, quitLabel)

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(hwnd)
	procTrackPopupMenu.Call(
		hMenu,
		tpmLeftAlign|tpmRightButton|tpmBottomAlign,
		uintptr(pt.X),
		uintptr(pt.Y),
		0,
		hwnd,
		0,
	)
	procPostMessageW.Call(hwnd, wmNull, 0, 0)
}

func (c *windowsController) handleCommand(cmdID uint32) {
	switch cmdID {
	case cmdOpenMain:
		procAllowSetForegroundWindow.Call(asfwAny)
		invokeOpenMain(c.cb, "")
	case cmdQuit:
		invokeQuit(c.cb)
		c.mu.Lock()
		hwnd := c.hwnd
		c.mu.Unlock()
		if hwnd != 0 {
			procPostMessageW.Call(hwnd, wmAppQuit, 0, 0)
		}
	}
}

func winWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	winCtrlMu.RLock()
	ctrl := winControllers[hwnd]
	if ctrl == nil {
		ctrl = pendingCtrl
	}
	winCtrlMu.RUnlock()

	if ctrl == nil {
		ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
		return ret
	}

	if taskbarCreatedID != 0 && uint32(msg) == taskbarCreatedID {
		ctrl.mu.Lock()
		st := ctrl.state
		hIcon := ctrl.hIcon
		ctrl.mu.Unlock()
		ctrl.addOrModifyTrayIcon(nimAdd, st, hIcon)
		return 0
	}

	switch uint32(msg) {
	case wmTrayCallback:
		event := uint32(lParam & 0xFFFF)
		switch event {
		case wmLButtonDblClk:
			procAllowSetForegroundWindow.Call(asfwAny)
			invokeOpenMain(ctrl.cb, "")
		case wmLButtonUp, wmRButtonUp, wmContextMenu:
			ctrl.showContextMenu(hwnd)
		case ninBalloonUserClick:
			ctrl.mu.Lock()
			key := ctrl.lastConsentKey
			ctrl.mu.Unlock()
			if key != "" {
				invokeOpenConsent(ctrl.cb, key)
			} else {
				invokeOpenMain(ctrl.cb, "overview")
			}
		}
		return 0

	case wmTimer:
		if wParam == trayRetryTimerID {
			ctrl.mu.Lock()
			st := ctrl.state
			hIcon := ctrl.hIcon
			ctrl.retryCount++
			attempts := ctrl.retryCount
			ctrl.mu.Unlock()

			if ctrl.addOrModifyTrayIcon(nimAdd, st, hIcon) || attempts >= trayRetryMax {
				procKillTimer.Call(hwnd, trayRetryTimerID)
			}
			return 0
		}

	case wmCommand:
		cmdID := uint32(wParam & 0xFFFF)
		ctrl.handleCommand(cmdID)
		return 0

	case wmAppUpdateState:
		ctrl.mu.Lock()
		st := ctrl.state
		oldIcon := ctrl.hIcon
		oldOwns := ctrl.ownsIcon
		ctrl.mu.Unlock()

		newIcon, newOwns := ctrl.createOrFallbackIcon(st)
		ctrl.mu.Lock()
		ctrl.hIcon = newIcon
		ctrl.ownsIcon = newOwns
		ctrl.mu.Unlock()
		ctrl.addOrModifyTrayIcon(nimModify, st, newIcon)
		if oldOwns && oldIcon != 0 && oldIcon != newIcon {
			procDestroyIcon.Call(oldIcon)
		}
		return 0

	case wmAppBalloon:
		ctrl.mu.Lock()
		bp := ctrl.pendingBalloon
		ctrl.pendingBalloon = nil
		ctrl.mu.Unlock()
		if bp != nil {
			ctrl.showBalloon(bp.title, bp.body)
		}
		return 0

	case wmAppQuit:
		procDestroyWindow.Call(hwnd)
		return 0

	case wmDestroy:
		procKillTimer.Call(hwnd, trayRetryTimerID)
		procPostQuitMessage.Call(0)
		return 0
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
	return ret
}

func createTrayIcon(st State) uintptr {
	const size = 32
	hdc, _, _ := procGetDC.Call(0)
	defer func() {
		if hdc != 0 {
			procReleaseDC.Call(0, hdc)
		}
	}()

	biv5 := bitmapV5Header{
		Size:        uint32(unsafe.Sizeof(bitmapV5Header{})),
		Width:       size,
		Height:      -size,
		Planes:      1,
		BitCount:    32,
		Compression: biBitfields,
		RedMask:     0x00FF0000,
		GreenMask:   0x0000FF00,
		BlueMask:    0x000000FF,
		AlphaMask:   0xFF000000,
		CSType:      lcsSRGB,
	}

	var bitsPtr unsafe.Pointer
	hbmColor, _, _ := procCreateDIBSection.Call(
		hdc,
		uintptr(unsafe.Pointer(&biv5)),
		dibRGBColors,
		uintptr(unsafe.Pointer(&bitsPtr)),
		0,
		0,
	)
	if hbmColor == 0 || bitsPtr == nil {
		return 0
	}
	defer procDeleteObject.Call(hbmColor)

	pixels := unsafe.Slice((*uint32)(bitsPtr), size*size)
	renderTrayPixels(pixels, size, st)

	var maskBits [size * 4]byte
	hbmMask, _, _ := procCreateBitmap.Call(size, size, 1, 1, uintptr(unsafe.Pointer(&maskBits[0])))
	if hbmMask == 0 {
		return 0
	}
	defer procDeleteObject.Call(hbmMask)

	ii := iconInfo{
		FIcon:    1,
		HbmMask:  hbmMask,
		HbmColor: hbmColor,
	}
	hIcon, _, _ := procCreateIconIndirect.Call(uintptr(unsafe.Pointer(&ii)))
	return hIcon
}

func renderTrayPixels(pixels []uint32, size int, st State) {
	// Pulse Core diagonal gradient palette.
	c0R, c0G, c0B := float64(0x0B), float64(0x13), float64(0x2B)
	c1R, c1G, c1B := float64(0x1E), float64(0x3A), float64(0x8A)
	c2R, c2G, c2B := float64(0x06), float64(0xB6), float64(0xD4)
	if st.Paused {
		c0R, c0G, c0B = 0x78, 0x35, 0x0F
		c1R, c1G, c1B = 0xB4, 0x53, 0x09
		c2R, c2G, c2B = 0xF5, 0x9E, 0x0B
	} else if !st.ServerOnline {
		c0R, c0G, c0B = 0x1E, 0x29, 0x3B
		c1R, c1G, c1B = 0x33, 0x41, 0x55
		c2R, c2G, c2B = 0x64, 0x74, 0x8B
	}

	cx, cy := float64(size)/2.0, float64(size)/2.0
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			px := float64(x) + 0.5
			py := float64(y) + 0.5
			if !inRoundedRect(px, py, 1.5, 1.5, float64(size)-3.0, float64(size)-3.0, 6.5) {
				pixels[y*size+x] = 0
				continue
			}

			// Diagonal gradient from bottom-left (0) to top-right (1).
			t := ((px / float64(size)) + (1.0 - py/float64(size))) * 0.5
			var r, g, b float64
			if t < 0.5 {
				u := t * 2.0
				r = c0R + (c1R-c0R)*u
				g = c0G + (c1G-c0G)*u
				b = c0B + (c1B-c0B)*u
			} else {
				u := (t - 0.5) * 2.0
				r = c1R + (c2R-c1R)*u
				g = c1G + (c2G-c1G)*u
				b = c1B + (c2B-c1B)*u
			}

			// 3 ascending rounded telemetry pulse bars.
			inBar1 := inCapsule(px, py, 10.5, 16.5, 22.0, 1.45)
			inBar2 := inCapsule(px, py, 15.5, 13.5, 22.0, 1.45)
			inBar3 := inCapsule(px, py, 20.5, 11.0, 22.0, 1.45)

			// Orbital sync arc & glowing cyan node at top-right.
			dx := px - cx
			dy := py - cy
			dist := math.Hypot(dx, dy)
			ang := math.Atan2(-(py-cy), px-cx) // math angle, 0=right, +pi/2=up
			inArc := dist >= 8.2 && dist <= 9.8 && !(ang > 0.25 && ang < 1.15)
			inNode := math.Hypot(px-(cx+9.0*math.Cos(0.74)), py-(cy-9.0*math.Sin(0.74))) <= 2.1

			if inBar1 || inBar2 || inBar3 {
				pixels[y*size+x] = packARGB(0xFF, 0xFF, 0xFF, 0xFF)
			} else if inNode {
				pixels[y*size+x] = packARGB(0xFF, 0x67, 0xE8, 0xF9)
			} else if inArc {
				pixels[y*size+x] = packARGB(0xFF, 0xE0, 0xF2, 0xFE)
			} else {
				pixels[y*size+x] = packARGB(0xFF, uint8(r), uint8(g), uint8(b))
			}

			// Pending status indicator dot at top-right if PendingCount > 0.
			if st.PendingCount > 0 {
				pd := math.Hypot(px-25.5, py-6.5)
				if pd <= 4.3 {
					pixels[y*size+x] = packARGB(0xFF, 0xEF, 0x44, 0x44)
				} else if pd <= 5.5 {
					pixels[y*size+x] = packARGB(0xFF, 0xFF, 0xFF, 0xFF)
				}
			}
		}
	}
}

func inCapsule(px, py, xCenter, yTop, yBottom, halfWidth float64) bool {
	if px < xCenter-halfWidth || px > xCenter+halfWidth || py < yTop-halfWidth || py > yBottom+halfWidth {
		return false
	}
	cy := math.Max(yTop, math.Min(py, yBottom))
	return math.Hypot(px-xCenter, py-cy) <= halfWidth
}

func inRoundedRect(px, py, rx, ry, rw, rh, radius float64) bool {
	if px < rx || px > rx+rw || py < ry || py > ry+rh {
		return false
	}
	cx := math.Max(rx+radius, math.Min(px, rx+rw-radius))
	cy := math.Max(ry+radius, math.Min(py, ry+rh-radius))
	return math.Hypot(px-cx, py-cy) <= radius
}

func packARGB(a, r, g, b uint8) uint32 {
	return uint32(a)<<24 | uint32(r)<<16 | uint32(g)<<8 | uint32(b)
}

func copyUTF16(dst []uint16, s string) {
	if len(dst) == 0 {
		return
	}
	encoded := utf16.Encode([]rune(s))
	maxCopy := len(dst) - 1
	if len(encoded) > maxCopy {
		encoded = encoded[:maxCopy]
	}
	copy(dst, encoded)
	dst[len(encoded)] = 0
}

func appendMenuString(hMenu uintptr, flags uint32, id uint32, label string) {
	ptr, err := syscall.UTF16PtrFromString(label)
	if err != nil {
		return
	}
	procAppendMenuW.Call(hMenu, uintptr(mfString|flags), uintptr(id), uintptr(unsafe.Pointer(ptr)))
}
