//go:build !windows

package authcli

import "os/exec"

func configureNoWindowCmd(cmd *exec.Cmd) {}
