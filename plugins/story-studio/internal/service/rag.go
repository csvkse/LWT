package service

import (
	"context"
	"fmt"
	"strings"
	"time"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/store"
)

// RAGMeta is emitted to callers / SSE streams to show retrieved references transparently.
type RAGMeta struct {
	Status   string    `json:"status"` // "hit" | "empty" | "skipped"
	Engine   string    `json:"engine,omitempty"`
	Degraded bool      `json:"degraded,omitempty"`
	TookMs   int64     `json:"took_ms,omitempty"`
	Reason   string    `json:"reason,omitempty"`
	Hits     []rag.Hit `json:"hits,omitempty"`
}

type ragMetaCallbackKey struct{}

// WithRAGMetaCallback attaches a callback to ctx so SSE handlers receive RAGMeta before deltas.
func WithRAGMetaCallback(ctx context.Context, fn func(RAGMeta)) context.Context {
	if fn == nil {
		return ctx
	}
	return context.WithValue(ctx, ragMetaCallbackKey{}, fn)
}

func emitRAGMeta(ctx context.Context, meta RAGMeta) {
	if fn, ok := ctx.Value(ragMetaCallbackKey{}).(func(RAGMeta)); ok && fn != nil {
		fn(meta)
	}
}

// BuildRPQuery extracts a concise (<300 rune) semantic query from recent RP turns.
func BuildRPQuery(turns []model.RPTurn, speakerName string) string {
	var parts []string
	if s := strings.TrimSpace(speakerName); s != "" {
		parts = append(parts, s)
	}
	for i := len(turns) - 1; i >= 0 && len(parts) < 3; i-- {
		c := strings.TrimSpace(turns[i].ActiveContent())
		if c == "" {
			continue
		}
		r := []rune(c)
		if len(r) > 140 {
			c = string(r[len(r)-140:])
		}
		parts = append(parts, c)
	}
	q := strings.Join(parts, " ")
	r := []rune(q)
	if len(r) > 300 {
		q = string(r[:300])
	}
	return strings.TrimSpace(q)
}

// BuildNovelQuery extracts a concise (<320 rune) semantic query for novel outline/chapter/rewrite.
func BuildNovelQuery(ch model.NovelChapter, instruction, selectedText string) string {
	var parts []string
	if s := strings.TrimSpace(ch.Title); s != "" {
		parts = append(parts, s)
	}
	if s := strings.TrimSpace(instruction); s != "" {
		parts = append(parts, s)
	}
	if s := strings.TrimSpace(selectedText); s != "" {
		r := []rune(s)
		if len(r) > 160 {
			s = string(r[:160])
		}
		parts = append(parts, s)
	} else if s := strings.TrimSpace(ch.BeatSheet); s != "" {
		r := []rune(s)
		if len(r) > 160 {
			s = string(r[:160])
		}
		parts = append(parts, s)
	}
	q := strings.Join(parts, " ")
	r := []rune(q)
	if len(r) > 320 {
		q = string(r[:320])
	}
	return strings.TrimSpace(q)
}

// ParseAtKBRefs extracts explicit `@kb:关键词` queries from assistant user input.
func ParseAtKBRefs(input string) []string {
	var queries []string
	for _, tok := range strings.Fields(input) {
		if strings.HasPrefix(tok, "@kb:") {
			q := strings.TrimSpace(strings.TrimPrefix(tok, "@kb:"))
			if q != "" {
				queries = append(queries, q)
			}
		}
	}
	return queries
}

func (s *Service) RAGStatus(ctx context.Context, refresh bool) rag.Status {
	if s.RAG == nil {
		return rag.Status{Configured: false, Available: false, State: "UNCONFIGURED"}
	}
	if refresh {
		s.RAG.ResetCircuit()
	}
	return s.RAG.Health(ctx)
}

func (s *Service) RAGSources(ctx context.Context) ([]rag.Source, error) {
	if s.RAG == nil {
		return nil, fmt.Errorf("rag client unconfigured")
	}
	return s.RAG.Sources(ctx)
}

func (s *Service) RAGSearch(ctx context.Context, req rag.SearchRequest) rag.SearchResponse {
	if s.RAG == nil {
		return rag.SearchResponse{OK: false, Skipped: "unconfigured"}
	}
	return s.RAG.Search(ctx, req, 12*time.Second)
}

// RetrieveMemories queries bound ReferenceRAG knowledge bases, deduplicates against local lorebook texts,
// fits results into maxTokens budget, and returns formatted memory strings plus transparent RAGMeta.
func (s *Service) RetrieveMemories(
	ctx context.Context,
	bindings []model.RAGBinding,
	query string,
	existingLoreTexts []string,
	excludeSourceKeys []string,
	maxTokens int,
	timeout time.Duration,
) ([]string, RAGMeta) {
	if s.RAG == nil || !s.RAG.Configured() {
		return nil, RAGMeta{Status: "skipped", Reason: "unconfigured"}
	}
	cfg, err := s.Store.GetSettings()
	if err != nil || cfg.RAG == nil || !cfg.RAG.Enabled {
		return nil, RAGMeta{Status: "skipped", Reason: "disabled"}
	}
	if len(bindings) == 0 {
		return nil, RAGMeta{Status: "skipped", Reason: "no_bindings"}
	}
	query = strings.TrimSpace(query)
	if query == "" {
		return nil, RAGMeta{Status: "skipped", Reason: "empty_query"}
	}

	kbIDs := make([]string, 0, len(bindings))
	roleByKB := make(map[string]string, len(bindings))
	nameByKB := make(map[string]string, len(bindings))
	for _, b := range bindings {
		if strings.TrimSpace(b.KBID) == "" {
			continue
		}
		kbIDs = append(kbIDs, b.KBID)
		roleByKB[b.KBID] = b.Role
		if b.KBName != "" {
			nameByKB[b.KBID] = b.KBName
		}
	}
	if len(kbIDs) == 0 {
		return nil, RAGMeta{Status: "skipped", Reason: "no_bindings"}
	}

	topK := cfg.RAG.TopK
	if topK <= 0 {
		topK = 4
	}
	if timeout <= 0 {
		ms := cfg.RAG.TimeoutMs
		if ms <= 0 {
			ms = 12000
		}
		timeout = time.Duration(ms) * time.Millisecond
	}

	snapshot, _ := ctx.Value(memoryKey{}).(store.MemorySnapshot)
	resp := s.RAG.Search(ctx, rag.SearchRequest{
		CacheVersion:      snapshot.Token,
		Query:             query,
		KBIDs:             kbIDs,
		TopK:              topK + 2, // fetch slightly more for dedupe headroom
		Mode:              "hybrid",
		ScoreThreshold:    cfg.RAG.ScoreThreshold,
		MaxChunkChars:     480,
		ExcludeSourceKeys: excludeSourceKeys,
	}, timeout)

	if !resp.OK {
		return nil, RAGMeta{Status: "skipped", Reason: resp.Skipped}
	}
	ranked := rag.DedupeAndRankHits(resp.Hits, existingLoreTexts, roleByKB, topK)
	if len(ranked) == 0 {
		return nil, RAGMeta{Status: "empty", Engine: resp.Engine, Degraded: resp.Degraded, TookMs: resp.TookMs}
	}

	if maxTokens <= 0 {
		maxTokens = 1800
	}
	usedTokens := 0
	formatted := make([]string, 0, len(ranked))
	keptHits := make([]rag.Hit, 0, len(ranked))
	for _, h := range ranked {
		if m, ok := ctx.Value(memoryKey{}).(store.MemorySnapshot); ok && h.KBID == m.KB && m.Files[h.SourceKey] == "" {
			continue
		}
		if h.KBName == "" && nameByKB[h.KBID] != "" {
			h.KBName = nameByKB[h.KBID]
		}
		prefix := "[资料]"
		switch h.Role {
		case "style":
			prefix = "[文风参考（仅参考节奏与描写，勿照搬情节）]"
		case "story_memory":
			prefix = "[前文记忆]"
		case "lore":
			prefix = "[设定考据]"
		}
		line := fmt.Sprintf("%s《%s》：%s", prefix, h.Title, strings.TrimSpace(h.Content))
		tok := storyctx.EstimateTokens(line)
		if usedTokens+tok > maxTokens && len(formatted) > 0 {
			break
		}
		usedTokens += tok
		formatted = append(formatted, line)
		keptHits = append(keptHits, h)
	}

	return formatted, RAGMeta{
		Status:   "hit",
		Engine:   resp.Engine,
		Degraded: resp.Degraded,
		TookMs:   resp.TookMs,
		Hits:     keptHits,
	}
}

type memoryKey struct{}

func (s *Service) retrieveNovel(ctx context.Context, p model.NovelProject, q string, lore, exclude []string, budget int, timeout time.Duration) ([]string, RAGMeta) {
	var bindings []model.RAGBinding
	for _, b := range p.RAGBindings {
		if b.Role == "story_memory" {
			m, err := s.Store.Memory(p.ID, "")
			if err != nil || !m.Indexed || m.KB != b.KBID {
				continue
			}
			ctx = context.WithValue(ctx, memoryKey{}, m)
		}
		bindings = append(bindings, b)
	}
	return s.RetrieveMemories(ctx, bindings, q, lore, exclude, budget, timeout)
}
