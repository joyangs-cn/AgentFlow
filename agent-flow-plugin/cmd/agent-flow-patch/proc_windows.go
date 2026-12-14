//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"syscall"
	"time"
)

const (
	winDetachedProcess = 0x00000008
	winCreateNoWindow  = 0x08000000

	processTerminate   = 0x0001
	processSynchronize = 0x00100000

	waitObject0 = 0x00000000
	waitTimeout = 0x00000102

	errInvalidParameter = syscall.Errno(87)
)

var (
	kernel32                = syscall.NewLazyDLL("kernel32.dll")
	procOpenProcess         = kernel32.NewProc("OpenProcess")
	procWaitForSingleObject = kernel32.NewProc("WaitForSingleObject")
	procTerminateProcess    = kernel32.NewProc("TerminateProcess")
	procCloseHandle         = kernel32.NewProc("CloseHandle")
)

func configureDetachedNoWindowCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winDetachedProcess | winCreateNoWindow,
	}
}

func waitAndStopProcess(pid int, timeout time.Duration, logf func(string, ...any)) error {
	if pid <= 0 {
		return nil
	}

	canTerminate := true
	handle, _, openErr := procOpenProcess.Call(uintptr(processSynchronize|processTerminate), 0, uintptr(uint32(pid)))
	if handle == 0 {
		if openErr == errInvalidParameter {
			logf("process %d already exited", pid)
			return nil
		}
		// Fallback to SYNCHRONIZE-only if terminate access is denied.
		handle, _, openErr2 := procOpenProcess.Call(uintptr(processSynchronize), 0, uintptr(uint32(pid)))
		if handle == 0 {
			if openErr2 == errInvalidParameter {
				logf("process %d already exited", pid)
				return nil
			}
			return fmt.Errorf("OpenProcess(%d): %v", pid, openErr)
		}
		canTerminate = false
	}
	defer procCloseHandle.Call(handle)

	var waitMs uintptr
	if timeout > 0 {
		ms := timeout.Milliseconds()
		if ms >= 0xFFFFFFFF {
			ms = 0xFFFFFFFE
		}
		waitMs = uintptr(uint32(ms))
	}

	ret, _, waitErr := procWaitForSingleObject.Call(handle, waitMs)
	switch uint32(ret) {
	case waitObject0:
		logf("process %d exited cleanly", pid)
		return nil
	case waitTimeout:
		if !canTerminate {
			return fmt.Errorf("process %d did not exit within %s (no terminate handle)", pid, timeout)
		}
		logf("process %d did not exit within %s; terminating", pid, timeout)
		tRet, _, tErr := procTerminateProcess.Call(handle, 1)
		if tRet == 0 {
			return fmt.Errorf("TerminateProcess(%d): %v", pid, tErr)
		}
		_, _, _ = procWaitForSingleObject.Call(handle, 3000)
		return nil
	default:
		return fmt.Errorf("WaitForSingleObject(%d) returned 0x%x: %v", pid, uint32(ret), waitErr)
	}
}
