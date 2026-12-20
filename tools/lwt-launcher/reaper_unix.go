//go:build unix

package main

import (
	"os"
	"os/signal"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type childExit struct {
	code int
	err  error
}

// childReaper runs a single unified wait4(-1, WNOHANG) loop so that when
// lwt-launcher runs as PID 1 (container entrypoint), reparented orphan plugin
// processes (e.g. defunct notify-center instances) are promptly reaped without
// racing against or stealing the exit code of the supervised WebHost child.
type childReaper struct {
	mu      sync.Mutex
	waiters map[int]chan childExit
	sigCh   chan os.Signal
	stopCh  chan struct{}
	once          sync.Once
	wg            sync.WaitGroup
	reapedOrphans atomic.Int64
}

func newChildReaper() *childReaper {
	return &childReaper{
		waiters: make(map[int]chan childExit),
		sigCh:   make(chan os.Signal, 16),
		stopCh:  make(chan struct{}),
	}
}

func (r *childReaper) start() {
	signal.Notify(r.sigCh, syscall.SIGCHLD)
	r.wg.Add(1)
	go r.loop()
}

func (r *childReaper) stop() {
	r.once.Do(func() {
		signal.Stop(r.sigCh)
		close(r.stopCh)
	})
	r.wg.Wait()
}

func (r *childReaper) loop() {
	defer r.wg.Done()
	// 周期兜底扫描防止极端情况下的 SIGCHLD 合并漏收。
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.sigCh:
			r.reapOnce()
		case <-ticker.C:
			r.reapOnce()
		case <-r.stopCh:
			r.reapOnce()
			return
		}
	}
}

func (r *childReaper) reapOnce() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	reaped := 0
	for {
		var ws syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &ws, syscall.WNOHANG, nil)
		if err == syscall.EINTR {
			continue
		}
		if pid <= 0 || err != nil {
			break
		}
		reaped++
		if ch, ok := r.waiters[pid]; ok {
			delete(r.waiters, pid)
			code := 1
			if ws.Exited() {
				code = ws.ExitStatus()
			} else if ws.Signaled() {
				code = 128 + int(ws.Signal())
			}
			ch <- childExit{code: code}
		} else {
			r.reapedOrphans.Add(1)
		}
	}
	return reaped
}

func (r *childReaper) lockStart()   { r.mu.Lock() }
func (r *childReaper) unlockStart() { r.mu.Unlock() }

func (r *childReaper) registerLocked(pid int) <-chan childExit {
	ch := make(chan childExit, 1)
	r.waiters[pid] = ch
	return ch
}
