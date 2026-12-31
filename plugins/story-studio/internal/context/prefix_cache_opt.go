package storyctx

import (
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/story-studio/internal/llm"
)

// BuildAppendOnlyMessages is the shared Prefix-Cache-friendly message assembler
// used by both Unified Assistant and Roleplay (RP) pipelines.
func BuildAppendOnlyMessages(system, summary string, history []llm.Message, finalUser llm.Message) []llm.Message {
	msgs := make([]llm.Message, 0, len(history)+3)
	msgs = append(msgs, llm.Message{Role: "system", Content: system})
	if s := strings.TrimSpace(summary); s != "" {
		msgs = append(msgs, llm.Message{Role: "system", Content: "【早期对话摘要】\n" + s})
	}
	for _, m := range history {
		if strings.TrimSpace(m.Content) == "" {
			continue
		}
		msgs = append(msgs, m)
	}
	if strings.TrimSpace(finalUser.Content) != "" || len(finalUser.Parts) > 0 {
		msgs = append(msgs, finalUser)
	}
	return msgs
}

// StaticPrefixPayload separates immutable world/character settings (placed in System Prompt
// for 85%-92% LLM Prefix Cache hit) from per-turn dynamic Lorebook/director notes
// (injected at the tail of the latest user turn so history prefix never shifts).
type StaticPrefixPayload struct {
	WorldSetting  string
	CharacterCard string
	WritingRules  string
}

type DynamicTailPayload struct {
	TriggeredLorebook []string
	RetrievedMemories []string
	DirectorNote      string
	CompactedRecap    string
}

// AssembleStaticSystemPrompt produces a deterministic byte-stable system prompt.
func AssembleStaticSystemPrompt(p StaticPrefixPayload) string {
	var parts []string
	if s := strings.TrimSpace(p.WorldSetting); s != "" {
		parts = append(parts, "【世界观设定】\n"+s)
	}
	if s := strings.TrimSpace(p.CharacterCard); s != "" {
		parts = append(parts, "【核心角色卡】\n"+s)
	}
	if s := strings.TrimSpace(p.WritingRules); s != "" {
		parts = append(parts, "【创作与扮演规范】\n"+s)
	}
	return strings.Join(parts, "\n\n")
}

// AppendDynamicTail injects per-turn Lorebook hits and director notes at the tail
// of the user message without mutating any earlier prefix bytes.
func AppendDynamicTail(userPrompt string, tail DynamicTailPayload) string {
	var blocks []string
	if len(tail.TriggeredLorebook) > 0 {
		var lore []string
		for _, item := range tail.TriggeredLorebook {
			if s := strings.TrimSpace(item); s != "" {
				lore = append(lore, "- "+s)
			}
		}
		if len(lore) > 0 {
			blocks = append(blocks, "[本轮触发世界书]\n"+strings.Join(lore, "\n"))
		}
	}
	if len(tail.RetrievedMemories) > 0 {
		var mems []string
		for _, item := range tail.RetrievedMemories {
			if s := strings.TrimSpace(item); s != "" {
				mems = append(mems, "- "+s)
			}
		}
		if len(mems) > 0 {
			blocks = append(blocks, "[相关记忆与参考资料]\n"+strings.Join(mems, "\n"))
		}
	}
	if s := strings.TrimSpace(tail.DirectorNote); s != "" {
		blocks = append(blocks, "[导演注释]\n"+s)
	}
	if len(blocks) == 0 {
		return userPrompt
	}
	return strings.TrimSpace(userPrompt) + "\n\n---\n" + strings.Join(blocks, "\n\n")
}

// InjectRAGMemoriesIntoMessages appends retrieved RAG memories to the tail of the latest user
// message without mutating system prompt or earlier history turns (preserving Prefix Cache).
func InjectRAGMemoriesIntoMessages(msgs []llm.Message, memories []string) []llm.Message {
	if len(msgs) == 0 || len(memories) == 0 {
		return msgs
	}
	out := make([]llm.Message, len(msgs))
	copy(out, msgs)
	for i := len(out) - 1; i >= 0; i-- {
		if out[i].Role == "user" {
			out[i].Content = AppendDynamicTail(out[i].Content, DynamicTailPayload{
				RetrievedMemories: memories,
			})
			return out
		}
	}
	return out
}

// ContextBudgetSnapshot tracks token utilization and triggers 75% Epoch compaction.
type ContextBudgetSnapshot struct {
	UsedTokens      int     `json:"usedTokens"`
	MaxTokens       int     `json:"maxTokens"`
	Ratio           float64 `json:"ratio"`
	ShouldCompact   bool    `json:"shouldCompact"`
	CompactedCount  int     `json:"compactedCount"`
}

func EvaluateContextBudget(usedTokens, maxTokens, compactedCount int, threshold float64) ContextBudgetSnapshot {
	if maxTokens <= 0 {
		maxTokens = 128000
	}
	if threshold <= 0 || threshold > 0.95 {
		threshold = 0.75
	}
	ratio := float64(usedTokens) / float64(maxTokens)
	if ratio > 1.0 {
		ratio = 1.0
	}
	return ContextBudgetSnapshot{
		UsedTokens:     usedTokens,
		MaxTokens:      maxTokens,
		Ratio:          ratio,
		ShouldCompact:  ratio >= threshold,
		CompactedCount: compactedCount,
	}
}

const (
	DefaultChapterSpillMaxEntries    = 32
	DefaultChapterSpillMaxTotalBytes = 8 * 1024 * 1024
	DefaultChapterSpillMaxEntryBytes = 2 * 1024 * 1024
	DefaultChapterSpillThreshold     = 8192
)

// ChapterSpillStore stores long chapter bodies in bounded memory (entry count,
// total byte cap, and TTL) so tools can read chunks on demand without blowing
// up the assistant context window.
type ChapterSpillStore struct {
	mu            sync.Mutex
	ttl           time.Duration
	maxEntries    int
	maxTotalBytes int
	totalBytes    int
	entries       map[string]chapterSpillEntry
	order         []string
}

type chapterSpillEntry struct {
	Text      string
	ByteSize  int
	ExpiresAt time.Time
}

func NewChapterSpillStore(ttl time.Duration) *ChapterSpillStore {
	return NewBoundedChapterSpillStore(ttl, DefaultChapterSpillMaxEntries, DefaultChapterSpillMaxTotalBytes)
}

func NewBoundedChapterSpillStore(ttl time.Duration, maxEntries, maxTotalBytes int) *ChapterSpillStore {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	if maxEntries <= 0 {
		maxEntries = DefaultChapterSpillMaxEntries
	}
	if maxTotalBytes <= 0 {
		maxTotalBytes = DefaultChapterSpillMaxTotalBytes
	}
	return &ChapterSpillStore{
		ttl:           ttl,
		maxEntries:    maxEntries,
		maxTotalBytes: maxTotalBytes,
		entries:       make(map[string]chapterSpillEntry),
	}
}

func (s *ChapterSpillStore) Count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked()
	return len(s.entries)
}

func (s *ChapterSpillStore) TotalBytes() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked()
	return s.totalBytes
}

func (s *ChapterSpillStore) Put(refID, text string) {
	if len(text) > DefaultChapterSpillMaxEntryBytes {
		text = text[:DefaultChapterSpillMaxEntryBytes]
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked()
	if prev, exists := s.entries[refID]; exists {
		s.totalBytes -= prev.ByteSize
		if s.totalBytes < 0 {
			s.totalBytes = 0
		}
	} else {
		s.order = append(s.order, refID)
	}
	size := len(text)
	s.entries[refID] = chapterSpillEntry{Text: text, ByteSize: size, ExpiresAt: time.Now().Add(s.ttl)}
	s.totalBytes += size
	for len(s.entries) > s.maxEntries || (s.totalBytes > s.maxTotalBytes && len(s.entries) > 1) {
		if len(s.order) == 0 {
			break
		}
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
}

func (s *ChapterSpillStore) pruneExpiredLocked() {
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

func (s *ChapterSpillStore) ReadChunk(refID string, offset, limit int) (string, bool, bool) {
	s.mu.Lock()
	s.pruneExpiredLocked()
	e, ok := s.entries[refID]
	s.mu.Unlock()
	if !ok {
		return "", false, false
	}
	runes := []rune(e.Text)
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 {
		limit = 1200
	}
	if offset >= len(runes) {
		return "", false, true
	}
	end := offset + limit
	if end > len(runes) {
		end = len(runes)
	}
	return string(runes[offset:end]), end < len(runes), true
}

// StoryReadOnlyCache provides short-TTL memoization for read-only story tools
// (such as workspace_manifest and style_metrics).
type StoryReadOnlyCache struct {
	mu      sync.Mutex
	ttl     time.Duration
	entries map[string]storyCacheEntry
}

type storyCacheEntry struct {
	Value     string
	ExpiresAt time.Time
}

func NewStoryReadOnlyCache(ttl time.Duration) *StoryReadOnlyCache {
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	return &StoryReadOnlyCache{ttl: ttl, entries: make(map[string]storyCacheEntry)}
}

func (c *StoryReadOnlyCache) Get(key string) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok || time.Now().After(e.ExpiresAt) {
		delete(c.entries, key)
		return "", false
	}
	return e.Value, true
}

func (c *StoryReadOnlyCache) Set(key, val string) {
	c.mu.Lock()
	c.entries[key] = storyCacheEntry{Value: val, ExpiresAt: time.Now().Add(c.ttl)}
	c.mu.Unlock()
}

func (c *StoryReadOnlyCache) Clear() {
	c.mu.Lock()
	c.entries = make(map[string]storyCacheEntry)
	c.mu.Unlock()
}

// StoryTraceRecord captures a compact tool/run execution trace entry for GET /api/traces.
type StoryTraceRecord struct {
	TraceID    string `json:"traceId"`
	Tool       string `json:"tool"`
	NovelID    string `json:"novelId,omitempty"`
	Cached     bool   `json:"cached"`
	DurationMs int64  `json:"durationMs"`
	Status     string `json:"status"`
	CreatedAt  string `json:"createdAt"`
}

// StoryTraceRingBuffer keeps the most recent N trace records in bounded memory.
type StoryTraceRingBuffer struct {
	mu       sync.Mutex
	capacity int
	items    []StoryTraceRecord
}

func NewStoryTraceRingBuffer(capacity int) *StoryTraceRingBuffer {
	if capacity <= 0 {
		capacity = 20
	}
	return &StoryTraceRingBuffer{capacity: capacity}
}

func (b *StoryTraceRingBuffer) Add(rec StoryTraceRecord) {
	if rec.CreatedAt == "" {
		rec.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	b.mu.Lock()
	b.items = append(b.items, rec)
	if len(b.items) > b.capacity {
		b.items = b.items[len(b.items)-b.capacity:]
	}
	b.mu.Unlock()
}

func (b *StoryTraceRingBuffer) List(limit int) []StoryTraceRecord {
	b.mu.Lock()
	defer b.mu.Unlock()
	if limit <= 0 || limit > len(b.items) {
		limit = len(b.items)
	}
	out := make([]StoryTraceRecord, 0, limit)
	for i := len(b.items) - 1; i >= len(b.items)-limit; i-- {
		out = append(out, b.items[i])
	}
	return out
}

// DefaultStoryTraces is the shared in-process trace ring buffer exposed by GET /api/traces.
var DefaultStoryTraces = NewStoryTraceRingBuffer(20)
