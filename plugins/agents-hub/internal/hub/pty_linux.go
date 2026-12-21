//go:build linux

package hub

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

type linuxWinsize struct {
	Rows uint16
	Cols uint16
	X    uint16
	Y    uint16
}

// startCommandInPTY spawns cmd attached to a freshly allocated Linux pseudo-terminal
// using only Go stdlib syscall ioctls (zero cgo, zero external modules).
func startCommandInPTY(cmd *exec.Cmd, cols, rows int) (*os.File, error) {
	if cols < 20 || cols > 400 {
		cols = 100
	}
	if rows < 6 || rows > 120 {
		rows = 24
	}
	ptmx, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	closePTMX := func() { _ = ptmx.Close() }

	slaveName, err := ptsnameLinux(ptmx)
	if err != nil {
		closePTMX()
		return nil, err
	}
	if err := unlockptLinux(ptmx); err != nil {
		closePTMX()
		return nil, err
	}
	if err := setPTYSize(ptmx, cols, rows); err != nil {
		closePTMX()
		return nil, err
	}

	tty, err := os.OpenFile(slaveName, os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		closePTMX()
		return nil, fmt.Errorf("open slave pty: %w", err)
	}
	defer tty.Close()

	cmd.Stdin = tty
	cmd.Stdout = tty
	cmd.Stderr = tty
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setsid = true
	cmd.SysProcAttr.Setctty = true
	cmd.SysProcAttr.Ctty = 0

	if err := cmd.Start(); err != nil {
		closePTMX()
		return nil, err
	}
	return ptmx, nil
}

func ptsnameLinux(ptmx *os.File) (string, error) {
	var n uint32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&n))); errno != 0 {
		return "", fmt.Errorf("TIOCGPTN: %w", errno)
	}
	return fmt.Sprintf("/dev/pts/%d", n), nil
}

func unlockptLinux(ptmx *os.File) error {
	var unlock int32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); errno != 0 {
		return fmt.Errorf("TIOCSPTLCK: %w", errno)
	}
	return nil
}

func setPTYSize(ptmx *os.File, cols, rows int) error {
	if ptmx == nil {
		return nil
	}
	if cols < 1 {
		cols = 80
	}
	if cols > 500 {
		cols = 500
	}
	if rows < 1 {
		rows = 24
	}
	if rows > 200 {
		rows = 200
	}
	ws := linuxWinsize{Rows: uint16(rows), Cols: uint16(cols)}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&ws))); errno != 0 {
		return fmt.Errorf("TIOCSWINSZ: %w", errno)
	}
	return nil
}
