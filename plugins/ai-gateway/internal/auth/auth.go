package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const ClientKeyPrefix = "lwt_gw_"

// GenerateClientKey returns the one-time plaintext key and its SHA-256 hex hash.
func GenerateClientKey() (plaintext string, hash string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	plaintext = ClientKeyPrefix + hex.EncodeToString(buf)
	return plaintext, HashClientKey(plaintext), nil
}

// HashClientKey returns the lowercase SHA-256 hex digest of key.
func HashClientKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// ConstantTimeEqual compares two strings without leaking their contents via timing.
func ConstantTimeEqual(a, b string) bool {
	if len(a) == 0 || len(b) == 0 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// MatchClientKey compares the hash of key against a stored hash in constant time.
func MatchClientKey(key, storedHash string) bool {
	if key == "" || storedHash == "" {
		return false
	}
	got := HashClientKey(key)
	return subtle.ConstantTimeCompare([]byte(got), []byte(storedHash)) == 1
}

// VerifyInternalSecret checks X-LWT-Internal-Secret against the configured secret.
func VerifyInternalSecret(headerValue, configured string) bool {
	if configured == "" || headerValue == "" {
		return false
	}
	return ConstantTimeEqual(headerValue, configured)
}

// ExtractClientKey extracts a ClientKey from the allowed headers. Query keys are never accepted.
func ExtractClientKey(r *http.Request) (key string, source string) {
	if auth := r.Header.Get("Authorization"); auth != "" {
		parts := strings.SplitN(auth, " ", 2)
		if len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") {
			if k := strings.TrimSpace(parts[1]); k != "" {
				return k, "authorization"
			}
		}
	}
	if k := strings.TrimSpace(r.Header.Get("x-api-key")); k != "" {
		return k, "x-api-key"
	}
	if k := strings.TrimSpace(r.Header.Get("x-goog-api-key")); k != "" {
		return k, "x-goog-api-key"
	}
	return "", ""
}

// ValidateScope checks protocol and alias scopes. Empty scope lists allow all.
func ValidateScope(allowedProtocols []string, allowedAliases []string, proto, alias string) error {
	if len(allowedProtocols) > 0 {
		ok := false
		for _, p := range allowedProtocols {
			if p == proto {
				ok = true
				break
			}
		}
		if !ok {
			return fmt.Errorf("client key is not allowed to use protocol %q", proto)
		}
	}
	if len(allowedAliases) > 0 {
		ok := false
		for _, a := range allowedAliases {
			if a == alias {
				ok = true
				break
			}
		}
		if !ok {
			return fmt.Errorf("client key is not allowed to use alias %q", alias)
		}
	}
	return nil
}

// RateLimiter is a fixed one-minute window limiter keyed by client key id.
type RateLimiter struct {
	mu      sync.Mutex
	windows map[string]*rateWindow
	now     func() time.Time
}

type rateWindow struct {
	start time.Time
	count int
}

func NewRateLimiter() *RateLimiter {
	return &RateLimiter{windows: make(map[string]*rateWindow), now: time.Now}
}

// Allow returns false when the key has exceeded its requests-per-minute budget.
func (l *RateLimiter) Allow(keyID string, rpm int) bool {
	if rpm <= 0 {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	w, ok := l.windows[keyID]
	if !ok || now.Sub(w.start) >= time.Minute {
		l.windows[keyID] = &rateWindow{start: now, count: 1}
		return true
	}
	if w.count >= rpm {
		return false
	}
	w.count++
	return true
}

// Reset clears all windows; used on key revocation.
func (l *RateLimiter) Reset(keyID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.windows, keyID)
}
