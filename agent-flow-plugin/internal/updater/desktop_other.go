//go:build !windows

package updater

import (
	"os/exec"
	"syscall"
)

func configureDetachedNoWindowCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
}
