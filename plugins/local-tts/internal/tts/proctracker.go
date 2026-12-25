package tts

import (
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

// ProcTracker tracks child processes spawned on demand by local engines so
// status can report memory usage and the admin can force-release them.
type ProcTracker struct {
	mu   sync.Mutex
	pids map[string]map[int]struct{}
}

// NewProcTracker returns an empty tracker.
func NewProcTracker() *ProcTracker {
	return &ProcTracker{pids: map[string]map[int]struct{}{}}
}

// Register records pid as a running child of engine.
func (t *ProcTracker) Register(engine string, pid int) {
	if t == nil || pid <= 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.pids[engine]
	if m == nil {
		m = map[int]struct{}{}
		t.pids[engine] = m
	}
	m[pid] = struct{}{}
}

// Unregister removes pid.
func (t *ProcTracker) Unregister(engine string, pid int) {
	if t == nil || pid <= 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if m := t.pids[engine]; m != nil {
		delete(m, pid)
		if len(m) == 0 {
			delete(t.pids, engine)
		}
	}
}

// Stats returns running process count and total RSS bytes for engine.
func (t *ProcTracker) Stats(engine string) (int, int64) {
	if t == nil {
		return 0, 0
	}
	t.mu.Lock()
	ids := make([]int, 0, len(t.pids[engine]))
	for pid := range t.pids[engine] {
		ids = append(ids, pid)
	}
	t.mu.Unlock()
	var total int64
	alive := 0
	for _, pid := range ids {
		rss, ok := procRSS(pid)
		if !ok {
			continue
		}
		alive++
		total += rss
	}
	return alive, total
}

// KillAll terminates every tracked child process of engine.
func (t *ProcTracker) KillAll(engine string) int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	ids := make([]int, 0, len(t.pids[engine]))
	for pid := range t.pids[engine] {
		ids = append(ids, pid)
	}
	t.mu.Unlock()
	n := 0
	for _, pid := range ids {
		if err := syscall.Kill(pid, syscall.SIGKILL); err == nil {
			n++
		}
	}
	return n
}

func procRSS(pid int) (int64, bool) {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/status")
	if err != nil {
		return 0, false
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				kb, err := strconv.ParseInt(fields[1], 10, 64)
				if err == nil {
					return kb * 1024, true
				}
			}
		}
	}
	return 0, false
}
