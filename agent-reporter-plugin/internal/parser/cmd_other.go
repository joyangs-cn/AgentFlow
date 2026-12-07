//go:build !windows

package parser

import "os/exec"

func configureNoWindowCmd(cmd *exec.Cmd) {}
