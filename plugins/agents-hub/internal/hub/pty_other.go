//go:build !linux

package hub

import (
	"errors"
	"os"
	"os/exec"
)

func startCommandInPTY(_ *exec.Cmd, _, _ int) (*os.File, error) {
	return nil, errors.New("embedded login PTY is only supported on Linux")
}

func setPTYSize(_ *os.File, _, _ int) error {
	return nil
}
