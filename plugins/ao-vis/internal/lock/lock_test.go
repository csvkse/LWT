package lock

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newTestManager(t *testing.T) *Manager {
	t.Helper()
	dir := t.TempDir()
	m, err := NewManager(dir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if fi, err := os.Stat(m.Dir()); err != nil || !fi.IsDir() {
		t.Fatalf("lock dir %q not created: %v", m.Dir(), err)
	}
	return m
}

// TestAcquireInProcessMutualExclusion 校验进程内互斥：持锁期间同键再次取锁必超时。
func TestAcquireInProcessMutualExclusion(t *testing.T) {
	m := newTestManager(t)
	ctx := context.Background()
	key := Key{Scope: "workspace", Kind: "books", ID: "book-001"}

	lk, err := m.Acquire(ctx, key, time.Second)
	if err != nil {
		t.Fatalf("first Acquire: %v", err)
	}

	start := time.Now()
	if _, err := m.Acquire(ctx, key, 120*time.Millisecond); !errors.Is(err, ErrLockTimeout) {
		t.Fatalf("second Acquire error = %v, want ErrLockTimeout", err)
	}
	if elapsed := time.Since(start); elapsed < 100*time.Millisecond {
		t.Errorf("second Acquire returned too early (%v); expected it to wait for the timeout", elapsed)
	}

	// 释放后重新可获取。
	lk.Release()
	lk.Release() // 幂等

	lk2, err := m.Acquire(ctx, key, time.Second)
	if err != nil {
		t.Fatalf("Acquire after Release: %v", err)
	}
	lk2.Release()
}

// TestDifferentKeysDoNotBlock 校验不同 (scope,kind,id) 分桶互不阻塞。
func TestDifferentKeysDoNotBlock(t *testing.T) {
	m := newTestManager(t)
	ctx := context.Background()
	lkA, err := m.Acquire(ctx, Key{Scope: "workspace", Kind: "books", ID: "a"}, time.Second)
	if err != nil {
		t.Fatalf("Acquire a: %v", err)
	}
	defer lkA.Release()
	lkB, err := m.Acquire(ctx, Key{Scope: "global", Kind: "books", ID: "a"}, 300*time.Millisecond)
	if err != nil {
		t.Fatalf("Acquire b (different key) should not block: %v", err)
	}
	lkB.Release()
}

// TestLockFileBlocksAndTimesOut 校验跨进程 flock 层：锁文件被他人持有时取锁超时。
func TestLockFileBlocksAndTimesOut(t *testing.T) {
	m := newTestManager(t)
	ctx := context.Background()
	key := Key{Scope: "workspace", Kind: "prompts", ID: "prompt-9"}

	// 锁文件名由键摘要派生，不得包含原始 ID（避免路径污染）。
	other := Key{Scope: "workspace", Kind: "prompts", ID: "prompt-9-other"}
	if key.digest() == other.digest() {
		t.Fatal("digest collision between distinct keys")
	}
	if strings.Contains(key.digest(), "prompt-9") || strings.Contains(key.digest(), "/") {
		t.Fatalf("digest %q must not embed the raw id", key.digest())
	}

	// 持有该键的 flock（相当于另一个进程），同键 Acquire 必须超时。
	release, err := m.TryLockFile(key)
	if err != nil {
		t.Fatalf("TryLockFile: %v", err)
	}
	if _, err := m.Acquire(ctx, key, 120*time.Millisecond); !errors.Is(err, ErrLockTimeout) {
		release()
		t.Fatalf("Acquire while flock held error = %v, want ErrLockTimeout", err)
	}
	release()

	lk, err := m.Acquire(ctx, key, time.Second)
	if err != nil {
		t.Fatalf("Acquire after flock released: %v", err)
	}
	lk.Release()

	// 锁文件只落在 stateDir/locks/ 下。
	entries, err := os.ReadDir(m.Dir())
	if err != nil {
		t.Fatalf("ReadDir(%q): %v", m.Dir(), err)
	}
	if len(entries) == 0 {
		t.Error("expected at least one lock file under stateDir/locks")
	}
	for _, e := range entries {
		if e.Name() != key.digest()+".lock" {
			t.Errorf("unexpected lock file %q", e.Name())
		}
	}
}

// TestAcquireCancelledContext 校验 ctx 取消时立即放弃等待。
func TestAcquireCancelledContext(t *testing.T) {
	m := newTestManager(t)
	key := Key{Scope: "workspace", Kind: "books", ID: "cancel-1"}
	lk, err := m.Acquire(context.Background(), key, time.Second)
	if err != nil {
		t.Fatalf("Acquire: %v", err)
	}
	defer lk.Release()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := m.Acquire(ctx, key, 2*time.Second); !errors.Is(err, ErrLockTimeout) {
		t.Fatalf("Acquire with cancelled ctx error = %v, want ErrLockTimeout", err)
	}
}

// TestCrossProcessLockExclusion 通过子进程验证真正的跨进程互斥。
func TestCrossProcessLockExclusion(t *testing.T) {
	if os.Getenv("AO_LOCK_CHILD") == "1" {
		return // 子进程模式由 TestLockHelperProcess 承担
	}
	m := newTestManager(t)
	key := Key{Scope: "workspace", Kind: "books", ID: "cross-1"}

	lk, err := m.Acquire(context.Background(), key, time.Second)
	if err != nil {
		t.Fatalf("Acquire: %v", err)
	}
	defer lk.Release()

	cmd := exec.Command(os.Args[0], "-test.run=TestLockHelperProcess", "-test.v")
	cmd.Env = append(os.Environ(),
		"AO_LOCK_CHILD=1",
		"AO_LOCK_STATE_DIR="+filepath.Dir(m.Dir()),
		"AO_LOCK_EXPECT=timeout",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child process failed: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "CHILD_RESULT=timeout") {
		t.Errorf("child did not report lock timeout:\n%s", out)
	}

	// 父进程释放后，子进程应能成功取锁。
	lk.Release()
	cmd2 := exec.Command(os.Args[0], "-test.run=TestLockHelperProcess", "-test.v")
	cmd2.Env = append(os.Environ(),
		"AO_LOCK_CHILD=1",
		"AO_LOCK_STATE_DIR="+filepath.Dir(m.Dir()),
		"AO_LOCK_EXPECT=acquired",
	)
	out2, err := cmd2.CombinedOutput()
	if err != nil {
		t.Fatalf("child process (2) failed: %v\n%s", err, out2)
	}
	if !strings.Contains(string(out2), "CHILD_RESULT=acquired") {
		t.Errorf("child did not acquire lock after release:\n%s", out2)
	}
}

// TestLockHelperProcess 是 TestCrossProcessLockExclusion 的子进程入口。
func TestLockHelperProcess(t *testing.T) {
	if os.Getenv("AO_LOCK_CHILD") != "1" {
		t.Skip("helper process only")
	}
	stateDir := os.Getenv("AO_LOCK_STATE_DIR")
	expect := os.Getenv("AO_LOCK_EXPECT")
	m, err := NewManager(stateDir)
	if err != nil {
		t.Fatalf("child NewManager: %v", err)
	}
	key := Key{Scope: "workspace", Kind: "books", ID: "cross-1"}
	lk, err := m.Acquire(context.Background(), key, 300*time.Millisecond)
	switch {
	case err == nil:
		lk.Release()
		t.Logf("CHILD_RESULT=acquired")
	case errors.Is(err, ErrLockTimeout):
		t.Logf("CHILD_RESULT=timeout")
	default:
		t.Fatalf("child unexpected error: %v", err)
	}
	_ = expect
}
