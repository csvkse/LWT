package rag

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	targetPluginID        = "reference-rag"
	maxResponseBytes      = 128 * 1024
	maxConcurrentRequests = 2
	semWaitTimeout        = 300 * time.Millisecond
	maxCacheEntries       = 64
	cacheTTL              = 30 * time.Second
	circuitOpenThreshold  = 3
	circuitOpenCooldown   = 30 * time.Second
	negativeCacheTTL      = 60 * time.Second
)

// Status represents the health and connectivity state of reference-rag.
type Status struct {
	Configured    bool   `json:"configured"`
	Available     bool   `json:"available"`
	State         string `json:"state"` // UNCONFIGURED, HEALTHY, DEGRADED, STOPPED, FORBIDDEN, NOT_INSTALLED, CIRCUIT_OPEN, ERROR
	Ready         bool   `json:"ready"`
	Version       string `json:"version,omitempty"`
	UptimeSeconds int64  `json:"uptime_seconds,omitempty"`
	Message       string `json:"message,omitempty"`
}

// Source represents a ReferenceRAG knowledge base or bookshelf.
type Source struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Type        string `json:"type,omitempty"`
	IsBookshelf bool   `json:"isBookshelf,omitempty"`
	Mode        string `json:"mode,omitempty"`
	Enabled     bool   `json:"enabled"`
}

// SearchRequest is the request payload sent to reference-rag /rag/search.
type SearchRequest struct {
	CacheVersion      string   `json:"-"`
	Query             string   `json:"query"`
	KBIDs             []string `json:"kbIds,omitempty"`
	TopK              int      `json:"topK,omitempty"`
	Mode              string   `json:"mode,omitempty"`
	ScoreThreshold    float64  `json:"scoreThreshold,omitempty"`
	MaxChunkChars     int      `json:"maxChunkChars,omitempty"`
	ExcludeSourceKeys []string `json:"excludeSourceKeys,omitempty"`
}

// Hit represents a single retrieved chunk from reference-rag.
type Hit struct {
	ID        string  `json:"id,omitempty"`
	KBID      string  `json:"kbId,omitempty"`
	KBName    string  `json:"kbName,omitempty"`
	Title     string  `json:"title,omitempty"`
	SourceKey string  `json:"sourceKey,omitempty"`
	Section   string  `json:"section,omitempty"`
	Content   string  `json:"content,omitempty"`
	Score     float64 `json:"score,omitempty"`
	Role      string  `json:"role,omitempty"` // lore | style | story_memory
}

// SearchResponse is the normalized search result.
type SearchResponse struct {
	OK       bool   `json:"ok"`
	Engine   string `json:"engine,omitempty"`
	Degraded bool   `json:"degraded,omitempty"`
	TookMs   int64  `json:"tookMs,omitempty"`
	Hits     []Hit  `json:"hits"`
	Skipped  string `json:"skipped,omitempty"`
}

type cacheEntry struct {
	resp      SearchResponse
	expiresAt time.Time
}

// Client is a resilient, bounded cross-plugin HTTP client for reference-rag via LWT PluginBroker.
type Client struct {
	hostURL        string
	internalSecret string
	callerID       string
	httpClient     *http.Client
	sem            chan struct{}

	mu               sync.Mutex
	consecutiveFails int
	circuitOpenUntil time.Time
	negState         string
	negMessage       string
	negCacheUntil    time.Time
	cache            map[string]cacheEntry
	cacheOrder       []string
	nowFunc          func() time.Time
}

// NewClientFromEnv creates a Client using LWT_HOST_INTERNAL_URL and LWT_INTERNAL_SECRET.
func NewClientFromEnv() *Client {
	hostURL := strings.TrimRight(strings.TrimSpace(os.Getenv("LWT_HOST_INTERNAL_URL")), "/")
	secret := strings.TrimSpace(os.Getenv("LWT_INTERNAL_SECRET"))
	return NewClient(hostURL, secret, "story-studio")
}

// NewClient creates a Client with explicit host URL and secret (useful for tests).
func NewClient(hostURL, internalSecret, callerID string) *Client {
	if callerID == "" {
		callerID = "story-studio"
	}
	return &Client{
		hostURL:        strings.TrimRight(strings.TrimSpace(hostURL), "/"),
		internalSecret: strings.TrimSpace(internalSecret),
		callerID:       callerID,
		httpClient:     &http.Client{},
		sem:            make(chan struct{}, maxConcurrentRequests),
		cache:          make(map[string]cacheEntry),
		nowFunc:        time.Now,
	}
}

// Configured reports whether host internal broker env vars are present.
func (c *Client) Configured() bool {
	return c != nil && c.hostURL != "" && c.internalSecret != ""
}

// ResetCircuit clears negative cache and circuit breaker state (e.g., manual re-probe).
func (c *Client) ResetCircuit() {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.consecutiveFails = 0
	c.circuitOpenUntil = time.Time{}
	c.negState = ""
	c.negMessage = ""
	c.negCacheUntil = time.Time{}
}

func (c *Client) now() time.Time {
	if c.nowFunc != nil {
		return c.nowFunc()
	}
	return time.Now()
}

func (c *Client) checkGuard() (blocked bool, state string, msg string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if c.negState != "" && now.Before(c.negCacheUntil) {
		return true, c.negState, c.negMessage
	}
	if !c.circuitOpenUntil.IsZero() && now.Before(c.circuitOpenUntil) {
		return true, "CIRCUIT_OPEN", "reference-rag 熔断冷却中"
	}
	return false, "", ""
}

func (c *Client) recordSuccess() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.consecutiveFails = 0
	c.circuitOpenUntil = time.Time{}
	c.negState = ""
	c.negMessage = ""
	c.negCacheUntil = time.Time{}
}

func (c *Client) recordFailure(statusCode int, errMsg string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if statusCode == http.StatusForbidden {
		c.negState = "FORBIDDEN"
		c.negMessage = "未授权：请在 reference-rag/plugin.json 配置 security.allowedCallers"
		c.negCacheUntil = now.Add(negativeCacheTTL)
		return
	}
	if statusCode == http.StatusNotFound {
		c.negState = "NOT_INSTALLED"
		c.negMessage = "reference-rag 插件未安装或未注册"
		c.negCacheUntil = now.Add(negativeCacheTTL)
		return
	}
	c.consecutiveFails++
	if c.consecutiveFails >= circuitOpenThreshold {
		c.circuitOpenUntil = now.Add(circuitOpenCooldown)
	}
}

type brokerInvokeReq struct {
	PluginId     string `json:"pluginId"`
	ActionOrPath string `json:"actionOrPath"`
	Method       string `json:"method,omitempty"`
	Payload      string `json:"payload,omitempty"`
	ContentType  string `json:"contentType,omitempty"`
}

type brokerInvokeResp struct {
	Success    *bool  `json:"success"`
	StatusCode int    `json:"statusCode"`
	Output     string `json:"output"`
	Error      string `json:"error"`
}

func (c *Client) invoke(ctx context.Context, method, operation string, payload interface{}, timeout time.Duration) (int, []byte, error) {
	if !c.Configured() {
		return 0, nil, errors.New("unconfigured")
	}
	select {
	case c.sem <- struct{}{}:
		defer func() { <-c.sem }()
	case <-time.After(semWaitTimeout):
		return 0, nil, errors.New("concurrency_limit")
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	}

	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	actionPath := strings.TrimSpace(operation)
	if actionPath != "" && !strings.HasPrefix(actionPath, "/") {
		actionPath = "/" + actionPath
	}

	envelope := brokerInvokeReq{
		PluginId:     targetPluginID,
		ActionOrPath: actionPath,
		Method:       method,
	}
	if payload != nil {
		pBytes, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, err
		}
		envelope.Payload = string(pBytes)
		envelope.ContentType = "application/json"
	}
	bodyBytes, err := json.Marshal(envelope)
	if err != nil {
		return 0, nil, err
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.hostURL+"/api/Plugins/Invoke", bytes.NewReader(bodyBytes))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.internalSecret)
	req.Header.Set("X-LWT-Caller-Plugin", c.callerID)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()

	limited := io.LimitReader(resp.Body, maxResponseBytes)
	data, err := io.ReadAll(limited)
	if err != nil {
		return resp.StatusCode, nil, err
	}

	// Unwrap LWT PluginInvokeResponse envelope ({ success, statusCode, output, error })
	var wrapped brokerInvokeResp
	if json.Unmarshal(data, &wrapped) == nil && wrapped.Success != nil {
		innerCode := wrapped.StatusCode
		if innerCode == 0 {
			if *wrapped.Success {
				innerCode = http.StatusOK
			} else {
				innerCode = resp.StatusCode
				if innerCode == http.StatusOK {
					innerCode = http.StatusBadGateway
				}
			}
		}
		if !*wrapped.Success && wrapped.Output == "" && wrapped.Error != "" {
			return innerCode, []byte(wrapped.Error), nil
		}
		return innerCode, []byte(wrapped.Output), nil
	}

	return resp.StatusCode, data, nil
}

// Health probes reference-rag /health via PluginBroker.
func (c *Client) Health(ctx context.Context) Status {
	if !c.Configured() {
		return Status{Configured: false, Available: false, State: "UNCONFIGURED", Message: "宿主内部通信环境变量未配置"}
	}
	if blocked, state, msg := c.checkGuard(); blocked {
		return Status{Configured: true, Available: false, State: state, Message: msg}
	}
	code, data, err := c.invoke(ctx, http.MethodGet, "health", nil, 1500*time.Millisecond)
	if err != nil {
		c.recordFailure(code, err.Error())
		return Status{Configured: true, Available: false, State: "ERROR", Message: err.Error()}
	}
	if code == http.StatusForbidden || code == http.StatusNotFound {
		c.recordFailure(code, string(data))
		_, state, msg := c.checkGuard()
		return Status{Configured: true, Available: false, State: state, Message: msg}
	}
	if code >= 400 || code == 0 {
		c.recordFailure(code, string(data))
		return Status{Configured: true, Available: false, State: "ERROR", Message: fmt.Sprintf("HTTP %d", code)}
	}
	var parsed struct {
		OK            bool   `json:"ok"`
		State         string `json:"state"`
		Ready         bool   `json:"ready"`
		Version       string `json:"version"`
		UptimeSeconds int64  `json:"uptimeSeconds"`
	}
	_ = json.Unmarshal(data, &parsed)
	c.recordSuccess()
	st := parsed.State
	if st == "" {
		if parsed.Ready || parsed.OK {
			st = "HEALTHY"
		} else {
			st = "STOPPED"
		}
	}
	avail := parsed.Ready || st == "HEALTHY" || st == "DEGRADED"
	return Status{
		Configured:    true,
		Available:     avail,
		State:         st,
		Ready:         parsed.Ready,
		Version:       parsed.Version,
		UptimeSeconds: parsed.UptimeSeconds,
	}
}

// Sources returns the list of enabled knowledge bases from reference-rag.
func (c *Client) Sources(ctx context.Context) ([]Source, error) {
	if !c.Configured() {
		return nil, errors.New("unconfigured")
	}
	if blocked, state, msg := c.checkGuard(); blocked {
		return nil, fmt.Errorf("%s: %s", state, msg)
	}
	code, data, err := c.invoke(ctx, http.MethodGet, "rag/sources", nil, 5*time.Second)
	if err != nil {
		c.recordFailure(code, err.Error())
		return nil, err
	}
	if code < 200 || code >= 300 {
		c.recordFailure(code, string(data))
		return nil, fmt.Errorf("reference-rag sources HTTP %d", code)
	}
	var parsed struct {
		OK      bool     `json:"ok"`
		Sources []Source `json:"sources"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, err
	}
	c.recordSuccess()
	return parsed.Sources, nil
}

func cacheKey(req SearchRequest) string {
	b, _ := json.Marshal(req)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:12])
}

func (c *Client) getCache(key string) (SearchResponse, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	ent, ok := c.cache[key]
	if !ok || c.now().After(ent.expiresAt) {
		return SearchResponse{}, false
	}
	return ent.resp, true
}

func (c *Client) setCache(key string, resp SearchResponse) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.cache) >= maxCacheEntries && len(c.cacheOrder) > 0 {
		oldest := c.cacheOrder[0]
		c.cacheOrder = c.cacheOrder[1:]
		delete(c.cache, oldest)
	}
	c.cache[key] = cacheEntry{resp: resp, expiresAt: c.now().Add(cacheTTL)}
	c.cacheOrder = append(c.cacheOrder, key)
}

// Search queries reference-rag /rag/search with bounded timeout, cache and circuit breaker.
// On any failure/timeout/circuit-open, it returns a non-blocking SearchResponse with Skipped set.
func (c *Client) Search(ctx context.Context, req SearchRequest, timeout time.Duration) SearchResponse {
	if !c.Configured() {
		return SearchResponse{OK: false, Skipped: "unconfigured"}
	}
	req.Query = strings.TrimSpace(req.Query)
	if req.Query == "" {
		return SearchResponse{OK: false, Skipped: "empty_query"}
	}
	if req.TopK <= 0 {
		req.TopK = 4
	}
	if req.MaxChunkChars <= 0 {
		req.MaxChunkChars = 500
	}
	if req.Mode == "" {
		req.Mode = "hybrid"
	}
	if timeout <= 0 {
		timeout = 12 * time.Second
	}

	key := cacheKey(req) + req.CacheVersion
	if cached, ok := c.getCache(key); ok {
		return cached
	}

	if blocked, state, _ := c.checkGuard(); blocked {
		return SearchResponse{OK: false, Skipped: strings.ToLower(state)}
	}

	code, data, err := c.invoke(ctx, http.MethodPost, "rag/search", req, timeout)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			c.recordFailure(code, err.Error())
		}
		reason := "error"
		if errors.Is(err, context.DeadlineExceeded) {
			reason = "timeout"
		} else if err.Error() == "concurrency_limit" {
			reason = "concurrency_limit"
		}
		return SearchResponse{OK: false, Skipped: reason}
	}
	if code == http.StatusServiceUnavailable {
		// STOPPED or unavailable: record failure & skip gracefully
		c.recordFailure(code, string(data))
		return SearchResponse{OK: false, Skipped: "unavailable"}
	}
	if code < 200 || code >= 300 {
		c.recordFailure(code, string(data))
		return SearchResponse{OK: false, Skipped: fmt.Sprintf("http_%d", code)}
	}

	var parsed SearchResponse
	if err := json.Unmarshal(data, &parsed); err != nil {
		return SearchResponse{OK: false, Skipped: "decode_error"}
	}
	c.recordSuccess()
	c.setCache(key, parsed)
	return parsed
}

// DedupeAndRankHits removes hits overlapping with existing lorebook texts, applies role weights,
// limits to at most 2 chunks per sourceKey, and returns ranked hits.
func DedupeAndRankHits(hits []Hit, existingTexts []string, roleByKB map[string]string, maxHits int) []Hit {
	if len(hits) == 0 {
		return nil
	}
	if maxHits <= 0 {
		maxHits = 5
	}
	existingSets := make([]map[string]struct{}, 0, len(existingTexts))
	for _, t := range existingTexts {
		if s := fourGrams(t); len(s) > 0 {
			existingSets = append(existingSets, s)
		}
	}

	type scored struct {
		hit Hit
		eff float64
	}
	candidates := make([]scored, 0, len(hits))
	for _, h := range hits {
		if strings.TrimSpace(h.Content) == "" {
			continue
		}
		if h.Role == "" && roleByKB != nil {
			h.Role = roleByKB[h.KBID]
		}
		hSet := fourGrams(h.Title + " " + h.Content)
		dup := false
		for _, es := range existingSets {
			if jaccard(hSet, es) >= 0.65 {
				dup = true
				break
			}
		}
		if dup {
			continue
		}
		weight := 1.0
		switch h.Role {
		case "story_memory":
			weight = 1.05
		case "style":
			weight = 0.95
		}
		score := h.Score
		if score <= 0 {
			score = 0.5
		}
		candidates = append(candidates, scored{hit: h, eff: score * weight})
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		return candidates[i].eff > candidates[j].eff
	})

	perSource := make(map[string]int)
	out := make([]Hit, 0, maxHits)
	for _, c := range candidates {
		sk := c.hit.SourceKey
		if sk != "" && perSource[sk] >= 2 {
			continue
		}
		if sk != "" {
			perSource[sk]++
		}
		out = append(out, c.hit)
		if len(out) >= maxHits {
			break
		}
	}
	return out
}

func fourGrams(s string) map[string]struct{} {
	runes := []rune(strings.ToLower(strings.TrimSpace(s)))
	if len(runes) < 4 {
		return nil
	}
	m := make(map[string]struct{}, len(runes)-3)
	for i := 0; i <= len(runes)-4; i++ {
		m[string(runes[i:i+4])] = struct{}{}
	}
	return m
}

func jaccard(a, b map[string]struct{}) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	inter := 0
	for k := range a {
		if _, ok := b[k]; ok {
			inter++
		}
	}
	union := len(a) + len(b) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}
