package agent

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

// RunState represents the explicit lifecycle state of an AI assistant turn.
type RunState string

const (
	StateIdle             RunState = "Idle"
	StateCompacting       RunState = "Compacting"
	StatePlanning         RunState = "Planning"
	StateToolRunning      RunState = "ToolRunning"
	StateAwaitingApproval RunState = "AwaitingApproval"
	StateFinalizing       RunState = "Finalizing"
	StateCompleted        RunState = "Completed"
	StateCancelled        RunState = "Cancelled"
	StateFailed           RunState = "Failed"
)

var allowedRunTransitions = map[RunState]map[RunState]bool{
	StateIdle:             {StateCompacting: true, StatePlanning: true, StateCancelled: true, StateFailed: true},
	StateCompacting:       {StatePlanning: true, StateCancelled: true, StateFailed: true},
	StatePlanning:         {StateToolRunning: true, StateFinalizing: true, StateCompleted: true, StateCancelled: true, StateFailed: true},
	StateToolRunning:      {StatePlanning: true, StateAwaitingApproval: true, StateFinalizing: true, StateCompleted: true, StateCancelled: true, StateFailed: true},
	StateAwaitingApproval: {StateToolRunning: true, StateCompleted: true, StateCancelled: true, StateFailed: true},
	StateFinalizing:       {StateCompleted: true, StateCancelled: true, StateFailed: true},
	StateCompleted:        {StateIdle: true},
	StateCancelled:        {StateIdle: true},
	StateFailed:           {StateIdle: true},
}

// RunStateMachine enforces valid turn state transitions and records history.
type RunStateMachine struct {
	current RunState
	history []RunState
}

func NewRunStateMachine() *RunStateMachine {
	return &RunStateMachine{current: StateIdle, history: []RunState{StateIdle}}
}

func (m *RunStateMachine) Current() RunState    { return m.current }
func (m *RunStateMachine) History() []RunState  { return append([]RunState(nil), m.history...) }

func (m *RunStateMachine) TryTransition(next RunState) bool {
	if m.current == next {
		return true
	}
	if !allowedRunTransitions[m.current][next] {
		return false
	}
	m.current = next
	m.history = append(m.history, next)
	return true
}

func (m *RunStateMachine) TransitionTo(next RunState) error {
	if !m.TryTransition(next) {
		return fmt.Errorf("invalid run state transition: %s -> %s", m.current, next)
	}
	return nil
}

// SpillStore stores oversized tool outputs in bounded session memory (Spill-to-Handle)
// so LLM receives a <=1.5 KiB preview + refId without breaking Append-Only Prefix Cache.
type SpillStore struct {
	mu             sync.Mutex
	capacity       int
	thresholdBytes int
	maxTotalBytes  int
	totalBytes     int
	ttl            time.Duration
	seq            int
	entries        map[string]*spillEntry
	order          []string
}

type spillEntry struct {
	RefID      string
	Source     string
	ArrayItems []any
	FullText   string
	ByteSize   int
	ExpiresAt  time.Time
}

const (
	ToolOutputReadName     = "tool_output_read"
	DefaultSpillThreshold  = 4096
	DefaultSpillPreview    = 8
	DefaultSpillCapacity   = 24
	DefaultSpillMaxTotal   = 4 * 1024 * 1024
	DefaultSpillMaxEntry   = 2 * 1024 * 1024
)

var spillArrayKeys = []string{"items", "results", "containers", "plugins", "services", "messages", "tasks", "entries"}

func NewSpillStore(capacity, thresholdBytes int, ttl time.Duration) *SpillStore {
	return NewBoundedSpillStore(capacity, thresholdBytes, DefaultSpillMaxTotal, ttl)
}

func NewBoundedSpillStore(capacity, thresholdBytes, maxTotalBytes int, ttl time.Duration) *SpillStore {
	if capacity <= 0 {
		capacity = DefaultSpillCapacity
	}
	if thresholdBytes <= 0 {
		thresholdBytes = DefaultSpillThreshold
	}
	if maxTotalBytes <= 0 {
		maxTotalBytes = DefaultSpillMaxTotal
	}
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	return &SpillStore{
		capacity:       capacity,
		thresholdBytes: thresholdBytes,
		maxTotalBytes:  maxTotalBytes,
		ttl:            ttl,
		entries:        make(map[string]*spillEntry),
	}
}

func (s *SpillStore) TotalBytes() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked()
	return s.totalBytes
}

func (s *SpillStore) Count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked()
	return len(s.entries)
}

func (s *SpillStore) SpillIfLarge(source, content string) string {
	if len(content) <= s.thresholdBytes {
		return content
	}
	var root map[string]any
	if err := json.Unmarshal([]byte(content), &root); err == nil && root != nil {
		for _, k := range spillArrayKeys {
			arr, ok := root[k].([]any)
			if !ok || len(arr) <= DefaultSpillPreview {
				continue
			}
			refID := s.put(&spillEntry{Source: source, ArrayItems: arr, ByteSize: len(content)})
			root[k] = arr[:DefaultSpillPreview]
			root["_spilled"] = map[string]any{
				"refId":    refID,
				"source":   source,
				"field":    k,
				"total":    len(arr),
				"returned": DefaultSpillPreview,
				"hasMore":  true,
				"hint":     fmt.Sprintf("Call %s(refId='%s', offset=%d, limit=10) to read more or filter with query.", ToolOutputReadName, refID, DefaultSpillPreview),
			}
			if b, err := json.Marshal(root); err == nil {
				return string(b)
			}
		}
	}
	capped := content
	if len(capped) > DefaultSpillMaxEntry {
		capped = capped[:DefaultSpillMaxEntry]
	}
	refID := s.put(&spillEntry{Source: source, FullText: capped, ByteSize: len(capped)})
	preview := content
	if len(preview) > 1200 {
		preview = preview[:1200] + "…"
	}
	b, _ := json.Marshal(map[string]any{
		"_spilled":   true,
		"refId":      refID,
		"source":     source,
		"totalChars": len(content),
		"preview":    preview,
		"hint":       fmt.Sprintf("Call %s(refId='%s', offset=1200, limit=1200) to read more.", ToolOutputReadName, refID),
	})
	return string(b)
}

func (s *SpillStore) Read(refID string, offset, limit int, query string) string {
	s.mu.Lock()
	s.pruneExpiredLocked()
	entry := s.entries[strings.TrimSpace(refID)]
	s.mu.Unlock()
	if entry == nil {
		b, _ := json.Marshal(map[string]any{"ok": false, "code": "ref_expired", "error": "spill ref not found or expired"})
		return string(b)
	}
	if offset < 0 {
		offset = 0
	}
	if entry.ArrayItems != nil {
		if limit <= 0 {
			limit = 10
		}
		if limit > 20 {
			limit = 20
		}
		q := strings.ToLower(strings.TrimSpace(query))
		matched := make([]any, 0, len(entry.ArrayItems))
		for _, item := range entry.ArrayItems {
			if q == "" {
				matched = append(matched, item)
				continue
			}
			raw, _ := json.Marshal(item)
			if strings.Contains(strings.ToLower(string(raw)), q) {
				matched = append(matched, item)
			}
		}
		end := offset + limit
		if offset > len(matched) {
			offset = len(matched)
		}
		if end > len(matched) {
			end = len(matched)
		}
		slice := matched[offset:end]
		b, _ := json.Marshal(map[string]any{
			"ok":       true,
			"refId":    entry.RefID,
			"source":   entry.Source,
			"total":    len(entry.ArrayItems),
			"matched":  len(matched),
			"offset":   offset,
			"returned": len(slice),
			"hasMore":  end < len(matched),
			"items":    slice,
		})
		return string(b)
	}
	if limit <= 0 {
		limit = 1200
	}
	if limit > 3000 {
		limit = 3000
	}
	end := offset + limit
	if offset > len(entry.FullText) {
		offset = len(entry.FullText)
	}
	if end > len(entry.FullText) {
		end = len(entry.FullText)
	}
	chunk := entry.FullText[offset:end]
	b, _ := json.Marshal(map[string]any{
		"ok":            true,
		"refId":         entry.RefID,
		"source":        entry.Source,
		"totalChars":    len(entry.FullText),
		"offset":        offset,
		"returnedChars": len(chunk),
		"hasMore":       end < len(entry.FullText),
		"content":       chunk,
	})
	return string(b)
}

func (s *SpillStore) Clear() {
	s.mu.Lock()
	s.entries = make(map[string]*spillEntry)
	s.order = nil
	s.totalBytes = 0
	s.mu.Unlock()
}

func (s *SpillStore) put(e *spillEntry) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked()
	s.seq++
	e.RefID = fmt.Sprintf("out_%02d", s.seq)
	e.ExpiresAt = time.Now().Add(s.ttl)
	if e.ByteSize < 0 {
		e.ByteSize = 0
	}
	s.entries[e.RefID] = e
	s.order = append(s.order, e.RefID)
	s.totalBytes += e.ByteSize
	for len(s.order) > s.capacity || (s.totalBytes > s.maxTotalBytes && len(s.order) > 1) {
		oldest := s.order[0]
		s.order = s.order[1:]
		if removed, ok := s.entries[oldest]; ok {
			s.totalBytes -= removed.ByteSize
			if s.totalBytes < 0 {
				s.totalBytes = 0
			}
			delete(s.entries, oldest)
		}
	}
	return e.RefID
}

func (s *SpillStore) pruneExpiredLocked() {
	now := time.Now()
	for id, e := range s.entries {
		if now.After(e.ExpiresAt) {
			s.totalBytes -= e.ByteSize
			if s.totalBytes < 0 {
				s.totalBytes = 0
			}
			delete(s.entries, id)
		}
	}
}

// ReadOnlyToolCache provides short-TTL memoization for R0 read-only tools.
type ReadOnlyToolCache struct {
	mu      sync.Mutex
	ttl     time.Duration
	entries map[string]cachedToolResult
}

type cachedToolResult struct {
	Domain    string
	Content   string
	ExpiresAt time.Time
}

func NewReadOnlyToolCache(ttl time.Duration) *ReadOnlyToolCache {
	if ttl <= 0 {
		ttl = 45 * time.Second
	}
	return &ReadOnlyToolCache{ttl: ttl, entries: make(map[string]cachedToolResult)}
}

func (c *ReadOnlyToolCache) Get(domain, tool, argsHash string) (string, bool) {
	key := domain + "|" + tool + "|" + argsHash
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok || time.Now().After(e.ExpiresAt) {
		delete(c.entries, key)
		return "", false
	}
	return e.Content, true
}

func (c *ReadOnlyToolCache) Set(domain, tool, argsHash, content string) {
	key := domain + "|" + tool + "|" + argsHash
	c.mu.Lock()
	c.entries[key] = cachedToolResult{Domain: domain, Content: content, ExpiresAt: time.Now().Add(c.ttl)}
	c.mu.Unlock()
}

func (c *ReadOnlyToolCache) InvalidateDomain(domain string) {
	c.mu.Lock()
	for k, v := range c.entries {
		if strings.EqualFold(v.Domain, domain) {
			delete(c.entries, k)
		}
	}
	c.mu.Unlock()
}

// TraceSpan & TraceRingBuffer provide lightweight OTel-style GenAI observability.
type TraceSpan struct {
	SpanID     string         `json:"spanId"`
	ParentID   string         `json:"parentId,omitempty"`
	Kind       string         `json:"kind"` // llm | tool | compact
	Name       string         `json:"name"`
	StartMs    int64          `json:"startMs"`
	DurationMs int64          `json:"durationMs"`
	Status     string         `json:"status"`
	Attrs      map[string]any `json:"attrs,omitempty"`
}

type TraceDiagnosis struct {
	LlmMs           int64   `json:"llmMs"`
	ToolMs          int64   `json:"toolMs"`
	CacheHitRate    float64 `json:"cacheHitRate"`
	CachedTokenRate float64 `json:"cachedTokenRate"`
	Bottleneck      string  `json:"bottleneck"`
}

type TraceSnapshot struct {
	TraceID         string         `json:"traceId"`
	TotalDurationMs int64          `json:"totalDurationMs"`
	InputTokens     int            `json:"inputTokens"`
	OutputTokens    int            `json:"outputTokens"`
	CachedTokens    int            `json:"cachedTokens"`
	Spans           []TraceSpan    `json:"spans"`
	Diagnosis       TraceDiagnosis `json:"diagnosis"`
}

type TraceCollector struct {
	mu           sync.Mutex
	traceID      string
	startedAt    time.Time
	inputTokens  int
	outputTokens int
	cachedTokens int
	spans        []TraceSpan
}

func NewTraceCollector() *TraceCollector {
	return &TraceCollector{traceID: randomHex(16), startedAt: time.Now()}
}

func (tc *TraceCollector) RecordUsage(input, output, cached int) {
	tc.mu.Lock()
	tc.inputTokens += input
	tc.outputTokens += output
	tc.cachedTokens += cached
	tc.mu.Unlock()
}

func (tc *TraceCollector) AddSpan(kind, name, parentID, status string, startMs, durationMs int64, attrs map[string]any) string {
	id := randomHex(8)
	tc.mu.Lock()
	tc.spans = append(tc.spans, TraceSpan{
		SpanID: id, ParentID: parentID, Kind: kind, Name: name,
		StartMs: startMs, DurationMs: durationMs, Status: status, Attrs: attrs,
	})
	tc.mu.Unlock()
	return id
}

func (tc *TraceCollector) Snapshot() TraceSnapshot {
	tc.mu.Lock()
	defer tc.mu.Unlock()
	var llmMs, toolMs int64
	var toolTotal, toolCacheHits int
	for _, s := range tc.spans {
		if s.Kind == "llm" {
			llmMs += s.DurationMs
		} else if s.Kind == "tool" {
			toolMs += s.DurationMs
			toolTotal++
			if hit, _ := s.Attrs["cacheHit"].(bool); hit {
				toolCacheHits++
			}
		}
	}
	var cacheRate, prefixRate float64
	if toolTotal > 0 {
		cacheRate = float64(toolCacheHits) / float64(toolTotal)
	}
	if tc.inputTokens > 0 {
		prefixRate = float64(tc.cachedTokens) / float64(tc.inputTokens)
	}
	bottleneck := "healthy"
	if toolMs > llmMs && toolMs > 3000 {
		bottleneck = "tool_bound"
	} else if llmMs > 15000 {
		bottleneck = "llm_bound"
	}
	return TraceSnapshot{
		TraceID:         tc.traceID,
		TotalDurationMs: time.Since(tc.startedAt).Milliseconds(),
		InputTokens:     tc.inputTokens,
		OutputTokens:    tc.outputTokens,
		CachedTokens:    tc.cachedTokens,
		Spans:           append([]TraceSpan(nil), tc.spans...),
		Diagnosis: TraceDiagnosis{
			LlmMs: llmMs, ToolMs: toolMs, CacheHitRate: cacheRate, CachedTokenRate: prefixRate, Bottleneck: bottleneck,
		},
	}
}

type TraceRingBuffer struct {
	mu       sync.Mutex
	capacity int
	items    []TraceSnapshot
}

func NewTraceRingBuffer(capacity int) *TraceRingBuffer {
	if capacity <= 0 {
		capacity = 20
	}
	return &TraceRingBuffer{capacity: capacity}
}

func (b *TraceRingBuffer) Add(s TraceSnapshot) {
	b.mu.Lock()
	b.items = append(b.items, s)
	if len(b.items) > b.capacity {
		b.items = b.items[len(b.items)-b.capacity:]
	}
	b.mu.Unlock()
}

func (b *TraceRingBuffer) List() []TraceSnapshot {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]TraceSnapshot, len(b.items))
	for i := range b.items {
		out[i] = b.items[len(b.items)-1-i]
	}
	return out
}

func randomHex(nBytes int) string {
	buf := make([]byte, nBytes)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}
