package share

import (
	"sync"
	"time"
)

// RateLimiter tracks failed password attempts per (token, clientIP) key.
type RateLimiter struct {
	mu          sync.Mutex
	maxAttempts int
	window      time.Duration
	entries     map[string]*attemptEntry
}

type attemptEntry struct {
	failures  int
	resetAt   time.Time
	blockedTo time.Time
}

// NewRateLimiter creates a limiter allowing maxAttempts failures within window before blocking for window.
func NewRateLimiter(maxAttempts int, window time.Duration) *RateLimiter {
	return &RateLimiter{
		maxAttempts: maxAttempts,
		window:      window,
		entries:     make(map[string]*attemptEntry),
	}
}

// IsBlocked returns true and remaining cooldown seconds if key is currently rate-limited.
func (rl *RateLimiter) IsBlocked(key string, now time.Time) (bool, int) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	e, ok := rl.entries[key]
	if !ok {
		return false, 0
	}
	if now.Before(e.blockedTo) {
		rem := int(e.blockedTo.Sub(now).Seconds()) + 1
		return true, rem
	}
	if now.After(e.resetAt) {
		delete(rl.entries, key)
	}
	return false, 0
}

// RecordFailure increments failure count and returns remaining attempts before block.
func (rl *RateLimiter) RecordFailure(key string, now time.Time) int {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	e, ok := rl.entries[key]
	if !ok || now.After(e.resetAt) {
		e = &attemptEntry{failures: 0, resetAt: now.Add(rl.window)}
		rl.entries[key] = e
	}
	e.failures++
	if e.failures >= rl.maxAttempts {
		e.blockedTo = now.Add(rl.window)
		return 0
	}
	return rl.maxAttempts - e.failures
}

// Reset clears failure tracking after a successful password verification.
func (rl *RateLimiter) Reset(key string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	delete(rl.entries, key)
}
