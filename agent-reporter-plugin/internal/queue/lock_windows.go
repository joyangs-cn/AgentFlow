//go:build windows

package queue

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

const (
	winDetachedProcess = 0x00000008
	winCreateNoWindow  = 0x08000000
	staleLockAge       = 5 * time.Minute
)

// TryLock attempts to acquire a non-blocking exclusive file lock for flushing.
func (q *Queue) TryLock() (func(), bool, error) {
	if err := os.MkdirAll(filepath.Dir(q.lockPath), 0o700); err != nil {
		return nil, false, err
	}
	f, err := os.OpenFile(q.lockPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		if os.IsExist(err) {
			if info, statErr := os.Stat(q.lockPath); statErr == nil && time.Since(info.ModTime()) > staleLockAge {
				_ = os.Remove(q.lockPath)
				f, err = os.OpenFile(q.lockPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
			} else {
				return nil, false, nil
			}
		}
		if err != nil {
			return nil, false, nil
		}
	}
	unlock := func() {
		_ = f.Close()
		_ = os.Remove(q.lockPath)
	}
	return unlock, true, nil
}

// SpawnFlush starts a detached background "agent-reporter flush --once" process.
func SpawnFlush(binaryPath string) error {
	if binaryPath == "" {
		var err error
		binaryPath, err = os.Executable()
		if err != nil {
			return err
		}
	}
	cmd := exec.Command(binaryPath, "flush", "--once")
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winDetachedProcess | winCreateNoWindow,
	}
	return cmd.Start()
}
