//go:build !windows

package assistant

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func configureNoWindowCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
	cmd.WaitDelay = 2 * time.Second
	if cmd.Cancel != nil {
		cmd.Cancel = func() error {
			if cmd.Process == nil {
				return nil
			}
			err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			if err == nil || errors.Is(err, syscall.ESRCH) {
				return nil
			}
			killErr := cmd.Process.Kill()
			if killErr == nil || errors.Is(killErr, os.ErrProcessDone) {
				return nil
			}
			return killErr
		}
	}
}
