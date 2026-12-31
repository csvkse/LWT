package adapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/netsec"
)

const (
	ErrCodeRateLimited      = "RATE_LIMITED"
	ErrCodeTransient        = "TRANSIENT_ERROR"
	ErrCodeChallengeBlocked = "CHALLENGE_BLOCKED"
	ErrCodeConfigInvalid    = "CONFIG_INVALID"
)

type AdapterCapabilities struct {
	SupportsCursor   bool
	SupportsETag     bool
	SupportsBackfill bool
	MaxItemsPerRun   int
}

type FetchRequest struct {
	Source         model.SourceConfig
	Checkpoint     *model.Checkpoint
	MaxItems       int
	DryRun         bool // test mode: <=5 items, no persistence
	QuotaExceeded  bool // if true, downgrade full_text to metadata_only
	StateDir       string
	HTTPClient     *http.Client
	AllowLocalTest bool
}

type FetchResult struct {
	Items          []*model.SignalItem
	NextCheckpoint *model.Checkpoint
	NotModified    bool
	ErrorCode      string
	RetryAfterSec  int
	LatencyMs      int64
}

type AdapterError struct {
	Code          string
	Message       string
	RetryAfterSec int
}

func (e *AdapterError) Error() string {
	if e.RetryAfterSec > 0 {
		return fmt.Sprintf("%s (retryAfter=%ds): %s", e.Code, e.RetryAfterSec, e.Message)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

type SourceAdapter interface {
	Type() string
	Capabilities() AdapterCapabilities
	ValidateConfig(cfg json.RawMessage, netCfg model.NetworkConfig) error
	Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error)
}

// Registry holds all registered SourceAdapter implementations and shared politeness controls.
type Registry struct {
	mu       sync.RWMutex
	adapters map[string]SourceAdapter
	limiter  *DomainRateLimiter
}

func NewRegistry() *Registry {
	lim := NewDomainRateLimiter()
	r := &Registry{
		adapters: make(map[string]SourceAdapter),
		limiter:  lim,
	}
	r.Register(NewWebRSSAdapter(lim))
	r.Register(NewWebHTMLAdapter(lim))
	r.Register(NewHTTPAPIAdapter(lim))
	r.Register(NewPaperArxivAdapter(lim))
	r.Register(NewExternalHTTPAdapter(lim))
	r.Register(NewExternalExecAdapter())
	return r
}

func (r *Registry) Register(a SourceAdapter) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.adapters[a.Type()] = a
}

func (r *Registry) Get(adapterType string) (SourceAdapter, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	a, ok := r.adapters[adapterType]
	return a, ok
}

// DomainRateLimiter enforces per-domain minimum intervals between outbound requests.
type DomainRateLimiter struct {
	mu       sync.Mutex
	lastCall map[string]time.Time
}

func NewDomainRateLimiter() *DomainRateLimiter {
	return &DomainRateLimiter{lastCall: make(map[string]time.Time)}
}

func (l *DomainRateLimiter) Wait(ctx context.Context, rawURL string, minInterval time.Duration) error {
	if minInterval <= 0 {
		return nil
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return nil
	}
	l.mu.Lock()
	last := l.lastCall[host]
	now := time.Now()
	waitDur := time.Duration(0)
	if !last.IsZero() {
		if next := last.Add(minInterval); next.After(now) {
			waitDur = next.Sub(now)
		}
	}
	l.lastCall[host] = now.Add(waitDur)
	l.mu.Unlock()

	if waitDur <= 0 {
		return nil
	}
	t := time.NewTimer(waitDur)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func getClient(req FetchRequest) (*http.Client, error) {
	if req.HTTPClient != nil {
		return req.HTTPClient, nil
	}
	timeout := time.Duration(req.Source.Politeness.TimeoutSec) * time.Second
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	return netsec.NewSafeHTTPClient(netsec.Options{
		Timeout:         timeout,
		Network:         req.Source.Network,
		AllowPrivateNet: req.AllowLocalTest,
	})
}

func effectiveContentMode(req FetchRequest) string {
	if req.DryRun || req.QuotaExceeded {
		return "metadata_only"
	}
	if req.Source.ContentMode == "" {
		return "metadata_only"
	}
	return req.Source.ContentMode
}

func parseTimeFlexible(raw string) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	layouts := []string{
		time.RFC3339,
		time.RFC3339Nano,
		time.RFC1123Z,
		time.RFC1123,
		time.RFC822Z,
		time.RFC822,
		"Mon, 2 Jan 2006 15:04:05 -0700",
		"Mon, 2 Jan 2006 15:04:05 MST",
		"2006-01-02T15:04:05Z",
		"2006-01-02 15:04:05",
		"2006-01-02",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}
