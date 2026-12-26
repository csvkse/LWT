// Package lock 实现 AO-Vis 的三层并发锁（§2.4.1）：
//
//	L1 进程内互斥：按 (scope, kind, id) 分桶的 sync.Mutex；
//	L2 跨进程文件锁：syscall.Flock 独占锁，锁文件落 stateDir/locks/（绝不写 workspace）；
//	L3 版本校验：由 server 层在持锁期间执行（乐观锁 If-Match）。
//
// 锁域红线（B4 不抢锁）：只锁 AO 自己的数据根，绝不锁 .agents。
package lock

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

// ErrLockTimeout 表示在给定超时内未能取得锁（HTTP 层映射为 409 AO_LOCK_TIMEOUT）。
var ErrLockTimeout = errors.New("ao: lock timeout")

// Key 是锁分桶键：(scope, kind, id)。
type Key struct {
	Scope string
	Kind  string
	ID    string
}

// String 返回稳定可读的键表示。
func (k Key) String() string { return k.Scope + "/" + k.Kind + "/" + k.ID }

// digest 返回键的稳定哈希，用于文件名（避免把用户 ID 直接拼进路径）。
func (k Key) digest() string {
	sum := sha256.Sum256([]byte(k.Scope + "\x00" + k.Kind + "\x00" + k.ID))
	return hex.EncodeToString(sum[:16])
}

// Manager 管理进程内分桶锁与跨进程文件锁。
type Manager struct {
	dir string

	mu    sync.Mutex
	buckets map[string]*bucket
}

type bucket struct {
	mu   sync.Mutex
	refs int
}

// NewManager 创建锁管理器。stateDir 为插件状态目录，锁文件写入 stateDir/locks/。
func NewManager(stateDir string) (*Manager, error) {
	if stateDir == "" {
		return nil, errors.New("ao: lock manager requires a state dir")
	}
	dir := filepath.Join(stateDir, "locks")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("ao: create lock dir: %w", err)
	}
	return &Manager{dir: dir, buckets: make(map[string]*bucket)}, nil
}

// Dir 返回锁文件目录（供 health 诊断）。
func (m *Manager) Dir() string { return m.dir }

// Lock 表示一次已持有的锁。必须调用 Release。
type Lock struct {
	m      *Manager
	key    Key
	bucket *bucket
	file   *os.File
	once   sync.Once
}

// Acquire 以 timeout 为上限获取 (scope, kind, id) 的独占锁。
// 先取进程内互斥锁，再取跨进程 flock；任一阶段超时都返回 ErrLockTimeout。
func (m *Manager) Acquire(ctx context.Context, key Key, timeout time.Duration) (*Lock, error) {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	deadline := time.Now().Add(timeout)

	b := m.bucketFor(key)
	if err := lockMutexUntil(ctx, b, deadline); err != nil {
		m.releaseRef(key)
		return nil, err
	}

	f, err := m.lockFileUntil(ctx, key, deadline)
	if err != nil {
		b.mu.Unlock()
		m.releaseRef(key)
		return nil, err
	}

	return &Lock{m: m, key: key, bucket: b, file: f}, nil
}

// Release 释放锁（幂等）。
func (l *Lock) Release() {
	if l == nil {
		return
	}
	l.once.Do(func() {
		if l.file != nil {
			// 解锁后不删除锁文件：删除会与并发打开者产生竞态（inode 换名）。
			// 锁文件固定在 stateDir/locks/ 下，不污染 workspace。
			_ = syscall.Flock(int(l.file.Fd()), syscall.LOCK_UN)
			_ = l.file.Close()
		}
		if l.bucket != nil {
			l.bucket.mu.Unlock()
		}
		l.m.releaseRef(l.key)
	})
}

// bucketFor 返回（必要时创建）key 对应的进程内锁桶，并增加引用计数。
func (m *Manager) bucketFor(key Key) *bucket {
	name := key.Scope + "|" + key.Kind + "|" + key.ID
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.buckets[name]
	if !ok {
		b = &bucket{}
		m.buckets[name] = b
	}
	b.refs++
	return b
}

// releaseRef 减少引用计数并在无人使用时回收桶，避免 map 无界增长。
func (m *Manager) releaseRef(key Key) {
	name := key.Scope + "|" + key.Kind + "|" + key.ID
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.buckets[name]
	if !ok {
		return
	}
	b.refs--
	if b.refs <= 0 {
		delete(m.buckets, name)
	}
}

// lockMutexUntil 在 deadline 之前轮询式地获取进程内互斥锁。
func lockMutexUntil(ctx context.Context, b *bucket, deadline time.Time) error {
	for {
		if b.mu.TryLock() {
			return nil
		}
		if err := sleepStep(ctx, deadline); err != nil {
			return err
		}
	}
}

// lockFileUntil 在 deadline 之前轮询式地获取跨进程 flock 独占锁。
func (m *Manager) lockFileUntil(ctx context.Context, key Key, deadline time.Time) (*os.File, error) {
	path := filepath.Join(m.dir, key.digest()+".lock")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("ao: open lock file: %w", err)
	}
	for {
		if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
			return f, nil
		} else if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			_ = f.Close()
			return nil, fmt.Errorf("ao: flock: %w", err)
		}
		if err := sleepStep(ctx, deadline); err != nil {
			_ = f.Close()
			return nil, err
		}
	}
}

// sleepStep 睡一小段；若已到 deadline 或 ctx 取消则返回 ErrLockTimeout。
func sleepStep(ctx context.Context, deadline time.Time) error {
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return ErrLockTimeout
	}
	step := 5 * time.Millisecond
	if remaining < step {
		step = remaining
	}
	t := time.NewTimer(step)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ErrLockTimeout
	case <-t.C:
		return nil
	}
}

// TryLockFile 仅用于测试/诊断：直接尝试对 key 的锁文件加 flock，成功则返回释放函数。
func (m *Manager) TryLockFile(key Key) (func(), error) {
	f, err := os.OpenFile(filepath.Join(m.dir, key.digest()+".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}
