package auth

import (
	"sync"
	"time"
)

type tokenWindow struct {
	reqTimes   []time.Time
	writeTimes []time.Time
}

// RateLimiter 按 Token ID 实现滑动时间窗限流，独立追踪总请求（requestsPerMinute）与写请求（writesPerMinute）。
type RateLimiter struct {
	mu      sync.Mutex
	windows map[string]*tokenWindow
	window  time.Duration
	now     func() time.Time
}

func NewRateLimiter() *RateLimiter {
	return &RateLimiter{
		windows: make(map[string]*tokenWindow),
		window:  time.Minute,
		now:     func() time.Time { return time.Now().UTC() },
	}
}

// Allow 判断给定 Token 在当前分钟窗内是否放行；拒绝时返回建议等待时长且不消耗配额。
func (rl *RateLimiter) Allow(tokenID string, cfg RateLimitConfig, isWrite bool) (bool, time.Duration) {
	if tokenID == "" {
		return false, rl.window
	}
	now := rl.now()
	cutoff := now.Add(-rl.window)

	rl.mu.Lock()
	defer rl.mu.Unlock()

	w, ok := rl.windows[tokenID]
	if !ok {
		w = &tokenWindow{}
		rl.windows[tokenID] = w
	}

	w.reqTimes = pruneBefore(w.reqTimes, cutoff)
	w.writeTimes = pruneBefore(w.writeTimes, cutoff)

	if cfg.RequestsPerMinute > 0 && len(w.reqTimes) >= cfg.RequestsPerMinute {
		retry := w.reqTimes[0].Add(rl.window).Sub(now)
		if retry < 0 {
			retry = 0
		}
		return false, retry
	}
	if isWrite && cfg.WritesPerMinute > 0 && len(w.writeTimes) >= cfg.WritesPerMinute {
		retry := w.writeTimes[0].Add(rl.window).Sub(now)
		if retry < 0 {
			retry = 0
		}
		return false, retry
	}

	if cfg.RequestsPerMinute > 0 {
		w.reqTimes = append(w.reqTimes, now)
	}
	if isWrite && cfg.WritesPerMinute > 0 {
		w.writeTimes = append(w.writeTimes, now)
	}
	return true, 0
}

// Reset 清除指定 Token 的限流状态（如密钥被删除时释放内存）。
func (rl *RateLimiter) Reset(tokenID string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	delete(rl.windows, tokenID)
}

func pruneBefore(times []time.Time, cutoff time.Time) []time.Time {
	idx := 0
	for idx < len(times) && !times[idx].After(cutoff) {
		idx++
	}
	if idx == 0 {
		return times
	}
	if idx >= len(times) {
		return times[:0]
	}
	copy(times, times[idx:])
	return times[:len(times)-idx]
}
