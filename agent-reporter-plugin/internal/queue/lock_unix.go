//go:build !windows

package queue

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

// TryLock attempts to acquire a non-blocking exclusive file lock for flushing.
func (q *Queue) TryLock() (func(), bool, error) {
	if err := os.MkdirAll(filepath.Dir(q.lockPath), 0o700); err != nil {
		return nil, false, err
	}
	f, err := os.OpenFile(q.lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, false, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, false, nil
		}
		return nil, false, err
	}
	unlock := func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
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
		Setsid: true,
	}
	return cmd.Start()
}
