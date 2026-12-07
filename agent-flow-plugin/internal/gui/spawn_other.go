//go:build !windows

package gui

import "os/exec"

func configureDetachedCmd(_ *exec.Cmd) {}

func configureNoWindowCmd(_ *exec.Cmd) {}
