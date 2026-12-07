//go:build windows

package parser

import (
	"os/exec"
	"syscall"
)

const winCreateNoWindow = 0x08000000

func configureNoWindowCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winCreateNoWindow,
	}
}
