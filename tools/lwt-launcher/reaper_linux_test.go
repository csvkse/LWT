//go:build linux

package main

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"
)

func TestChildReaper_ReapsOrphansAndPreservesSupervisedExitCode(t *testing.T) {
	// Become a child subreaper so reparented grandchildren route to this test process
	// just like PID 1 inside a container (no root privilege required).
	const prSetChildSubreaper = 36
	if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0, 0, 0, 0); errno != 0 {
		t.Fatalf("PR_SET_CHILD_SUBREAPER failed: %v", errno)
	}
	defer func() {
		_, _, _ = syscall.Syscall6(syscall.SYS_PRCTL, prSetChildSubreaper, 0, 0, 0, 0, 0)
	}()

	reaper := newChildReaper()
	reaper.start()
	defer reaper.stop()

	l := newLauncher(loadConfig(), nil, os.Stdout, os.Stderr)
	l.reaper = reaper

	// 1. Direct supervised child spawns a background grandchild and exits immediately with code 42.
	_, done, err := l.start(launchTarget{
		command: "/bin/sh",
		args:    []string{"-c", "(sleep 0.12; exit 0) & exit 42"},
	})
	if err != nil {
		t.Fatalf("start failed: %v", err)
	}
	select {
	case res := <-done:
		if res.code != 42 {
			t.Fatalf("expected supervised exit code 42, got %d (err=%v)", res.code, res.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for supervised child exit")
	}

	// 2. Confirm the reparented grandchild exits and is cleanly reaped by childReaper.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if reaper.reapedOrphans.Load() >= 1 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("expected reaper to reap reparented orphan grandchild, got reapedOrphans=%d", reaper.reapedOrphans.Load())
}

func TestLauncher_FallbackStartWithoutReaper(t *testing.T) {
	l := newLauncher(loadConfig(), nil, os.Stdout, os.Stderr)
	if _, err := exec.LookPath("/bin/sh"); err != nil {
		t.Skip("/bin/sh not available")
	}
	_, done, err := l.start(launchTarget{
		command: "/bin/sh",
		args:    []string{"-c", "exit 43"},
	})
	if err != nil {
		t.Fatalf("start failed: %v", err)
	}
	res := <-done
	if res.code != 43 {
		t.Fatalf("expected exit code 43, got %d", res.code)
	}
}
