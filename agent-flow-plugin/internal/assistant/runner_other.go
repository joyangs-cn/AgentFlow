//go:build !windows

package assistant

import "os/exec"

func configureNoWindowCmd(_ *exec.Cmd) {}
