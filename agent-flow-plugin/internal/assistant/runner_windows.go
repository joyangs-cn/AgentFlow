//go:build windows

package assistant

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
)

const winCreateNoWindow = 0x08000000

func configureNoWindowCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= winCreateNoWindow
	cmd.WaitDelay = 2 * time.Second
	if cmd.Cancel != nil {
		cmd.Cancel = func() error {
			if cmd.Process == nil {
				return nil
			}
			tkCtx, tkCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer tkCancel()
			tk := exec.CommandContext(tkCtx, "taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid))
			tk.SysProcAttr = &syscall.SysProcAttr{CreationFlags: winCreateNoWindow}
			_ = tk.Run()
			if err := cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
				return err
			}
			return nil
		}
	}
}
