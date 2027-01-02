package service

import "sync"

type keyedEntry struct {
	mu   sync.Mutex
	refs int
}

// KeyedMutex 提供按 key（如 vaultID + "\x00" + normPath）细粒度互斥锁，
// 通过引用计数在最后一个持有者释放后自动回收，避免内存无限增长且无哈希碰撞假共享。
type KeyedMutex struct {
	mu      sync.Mutex
	entries map[string]*keyedEntry
}

func NewKeyedMutex() *KeyedMutex {
	return &KeyedMutex{
		entries: make(map[string]*keyedEntry),
	}
}

// Lock 获取指定 key 的互斥锁，返回幂等的 unlock 回调。
func (km *KeyedMutex) Lock(key string) func() {
	km.mu.Lock()
	if km.entries == nil {
		km.entries = make(map[string]*keyedEntry)
	}
	e, ok := km.entries[key]
	if !ok {
		e = &keyedEntry{}
		km.entries[key] = e
	}
	e.refs++
	km.mu.Unlock()

	e.mu.Lock()

	var once sync.Once
	return func() {
		once.Do(func() {
			e.mu.Unlock()
			km.mu.Lock()
			e.refs--
			if e.refs == 0 {
				delete(km.entries, key)
			}
			km.mu.Unlock()
		})
	}
}

// LockPair 按字典序锁定两个 key（相同 key 仅锁一次），防止 Move/Rename 等双路径操作死锁。
func (km *KeyedMutex) LockPair(keyA, keyB string) func() {
	if keyA == keyB {
		return km.Lock(keyA)
	}
	if keyA > keyB {
		keyA, keyB = keyB, keyA
	}
	unlockA := km.Lock(keyA)
	unlockB := km.Lock(keyB)
	return func() {
		unlockB()
		unlockA()
	}
}

// ActiveCount 返回当前活跃锁条目数（供测试与诊断）。
func (km *KeyedMutex) ActiveCount() int {
	km.mu.Lock()
	defer km.mu.Unlock()
	return len(km.entries)
}
