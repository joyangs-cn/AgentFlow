//go:build !windows

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func configureDetachedNoWindowCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
}

func waitAndStopProcess(pid int, timeout time.Duration, logf func(string, ...any)) error {
	if pid <= 0 {
		return nil
	}

	if !isProcessAlive(pid) {
		logf("process %d already exited", pid)
		return nil
	}

	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		if !isProcessAlive(pid) {
			logf("process %d exited cleanly", pid)
			return nil
		}
	}

	logf("process %d did not exit within %s; sending SIGKILL", pid, timeout)
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("kill(%d, SIGKILL): %w", pid, err)
	}

	killDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(killDeadline) {
		if !isProcessAlive(pid) {
			return nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	return nil
}

func isProcessAlive(pid int) bool {
	var ws syscall.WaitStatus
	wpid, werr := syscall.Wait4(pid, &ws, syscall.WNOHANG, nil)
	if wpid == pid {
		return false
	}
	if wpid == 0 && werr == nil {
		return true
	}

	err := syscall.Kill(pid, 0)
	if errors.Is(err, syscall.ESRCH) {
		return false
	}
	if err != nil && !errors.Is(err, syscall.EPERM) {
		return false
	}
	return !isZombieProcess(pid)
}

func isZombieProcess(pid int) bool {
	switch runtime.GOOS {
	case "linux":
		data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if err != nil {
			return errors.Is(err, os.ErrNotExist)
		}
		idx := bytes.LastIndexByte(data, ')')
		if idx < 0 || idx+2 >= len(data) {
			return false
		}
		state := data[idx+2]
		return state == 'Z' || state == 'X'
	case "darwin":
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, "/bin/ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
		if err != nil {
			return true
		}
		s := strings.TrimSpace(string(out))
		return s == "" || strings.HasPrefix(s, "Z")
	default:
		return false
	}
}
