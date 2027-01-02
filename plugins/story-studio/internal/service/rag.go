package service

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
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
	excluded := make(map[string]bool, len(excludeSourceKeys))
	for _, k := range excludeSourceKeys {
		if trimmed := strings.TrimSpace(k); trimmed != "" {
			excluded[trimmed] = true
		}
	}
	usedTokens := 0
	formatted := make([]string, 0, len(ranked))
	keptHits := make([]rag.Hit, 0, len(ranked))
	for _, h := range ranked {
		if excluded[strings.TrimSpace(h.SourceKey)] {
			continue
		}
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

	if len(formatted) == 0 {
		return nil, RAGMeta{Status: "empty", Engine: resp.Engine, Degraded: resp.Degraded, TookMs: resp.TookMs}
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

// DefaultMemoryReconcileDebounce is the default per-novel coalescing window for
// background ReferenceRAG incremental reconciliation after memory/ changes.
const DefaultMemoryReconcileDebounce = 15 * time.Second

// QuickSetupMemoryRequest configures POST /api/novels/{id}/memory/quick-setup.
type QuickSetupMemoryRequest struct {
	KBName             string `json:"kb_name,omitempty"`
	AutoSyncMemory     *bool  `json:"auto_sync_memory,omitempty"`
	IncludeAllChapters bool   `json:"include_all_chapters,omitempty"`
}

// QuickSetupMemoryResult reports the full bound state after quick-setup.
type QuickSetupMemoryResult struct {
	OK               bool                 `json:"ok"`
	KBID             string               `json:"kb_id"`
	KBName           string               `json:"kb_name"`
	KBCreated        bool                 `json:"kb_created"`
	ConnectorID      string               `json:"connector_id"`
	ConnectorCreated bool                 `json:"connector_created"`
	MemoryPath       string               `json:"memory_path"`
	AutoSyncMemory   bool                 `json:"auto_sync_memory"`
	IncludedChapters int                  `json:"included_chapters"`
	ReconcileStatus  string               `json:"reconcile_status"` // "synced" | "skipped_empty" | "queued" | "error"
	ReconcileJobID   string               `json:"reconcile_job_id,omitempty"`
	ReconcileError   string               `json:"reconcile_error,omitempty"`
	Project          model.NovelProject   `json:"project"`
	Memory           store.MemorySnapshot `json:"memory"`
}

// MemorySettingsRequest configures PATCH /api/novels/{id}/memory/settings.
type MemorySettingsRequest struct {
	AutoSyncMemory     *bool `json:"auto_sync_memory,omitempty"`
	IncludeAllChapters bool  `json:"include_all_chapters,omitempty"`
}

// MemorySettingsResult reports updated memory auto-sync settings.
type MemorySettingsResult struct {
	OK               bool                 `json:"ok"`
	AutoSyncMemory   bool                 `json:"auto_sync_memory"`
	IncludedChapters int                  `json:"included_chapters"`
	Project          model.NovelProject   `json:"project"`
	Memory           store.MemorySnapshot `json:"memory"`
}

// ReconcileResult summarizes one ReferenceRAG incremental reconciliation attempt.
type ReconcileResult struct {
	Status       string `json:"status"` // "synced" | "skipped_empty" | "skipped_unbound" | "queued"
	KBID         string `json:"kb_id,omitempty"`
	ConnectorID  string `json:"connector_id,omitempty"`
	JobID        string `json:"job_id,omitempty"`
	PendingCount int    `json:"pending_count,omitempty"`
}

// QuickSetupMemory finds or creates a dedicated ReferenceRAG KB and Folder connector
// for a novel's memory/ directory, binds it as role="story_memory", optionally enables
// AutoSyncMemory and includes all non-empty chapters, and triggers an initial reconcile.
func (s *Service) QuickSetupMemory(ctx context.Context, novelID string, req QuickSetupMemoryRequest) (QuickSetupMemoryResult, error) {
	if s.RAG == nil || !s.RAG.Configured() {
		return QuickSetupMemoryResult{}, errors.New("ReferenceRAG 未配置或不可用")
	}
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return QuickSetupMemoryResult{}, err
	}
	snap, err := s.Store.Memory(novelID, "")
	if err != nil {
		return QuickSetupMemoryResult{}, err
	}

	kbName := strings.TrimSpace(req.KBName)
	if kbName == "" {
		title := strings.TrimSpace(detail.Project.Title)
		if title == "" {
			title = novelID
		}
		kbName = title + "-作品记忆"
	}

	// Step 1: Find or create dedicated physical knowledge base.
	kbs, err := s.RAG.ListKnowledgeBases(ctx)
	if err != nil {
		return QuickSetupMemoryResult{}, fmt.Errorf("查询 ReferenceRAG 知识库列表失败: %w", err)
	}
	var targetKB rag.KnowledgeBase
	kbCreated := false
	for _, kb := range kbs {
		if kb.ID != "" && !kb.IsBookshelf && strings.EqualFold(strings.TrimSpace(kb.Name), kbName) {
			targetKB = kb
			break
		}
	}
	if targetKB.ID == "" {
		desc := fmt.Sprintf("故事工坊作品《%s》专用记忆知识库", strings.TrimSpace(detail.Project.Title))
		created, err := s.RAG.CreateKnowledgeBase(ctx, kbName, desc)
		if err != nil {
			return QuickSetupMemoryResult{}, fmt.Errorf("创建 ReferenceRAG 知识库失败: %w", err)
		}
		if created.ID == "" {
			return QuickSetupMemoryResult{}, errors.New("创建 ReferenceRAG 知识库未返回有效 ID")
		}
		targetKB = created
		if targetKB.Name == "" {
			targetKB.Name = kbName
		}
		kbCreated = true
	}

	// Step 2: Find or create Folder connector pointing to novel's memory/ directory (*.md).
	connectors, err := s.RAG.ListConnectors(ctx, targetKB.ID)
	if err != nil {
		return QuickSetupMemoryResult{}, fmt.Errorf("查询知识库连接器失败: %w", err)
	}
	targetConn, foundConn := findMemoryFolderConnector(connectors, snap.Path)
	connectorCreated := false
	if !foundConn {
		created, err := s.RAG.CreateFolderConnector(ctx, targetKB.ID, snap.Path, "*.md")
		if err != nil {
			return QuickSetupMemoryResult{}, fmt.Errorf("创建 Folder 连接器失败: %w", err)
		}
		targetConn = created
		connectorCreated = true
	}

	// Step 3 & 4: Bind KB as story_memory, apply auto_sync_memory and optional include_all_chapters.
	p := detail.Project
	bindings := make([]model.RAGBinding, 0, len(p.RAGBindings)+1)
	for _, b := range p.RAGBindings {
		if b.Role == "story_memory" {
			continue
		}
		bindings = append(bindings, b)
	}
	bindings = append(bindings, model.RAGBinding{
		KBID:   targetKB.ID,
		KBName: targetKB.Name,
		Role:   "story_memory",
	})
	p.RAGBindings = bindings
	if req.AutoSyncMemory != nil {
		p.AutoSyncMemory = *req.AutoSyncMemory
	}

	var changedChapters []model.NovelChapter
	if req.IncludeAllChapters {
		for _, ch := range detail.Chapters {
			if !ch.InMemory && strings.TrimSpace(ch.ContentMD) != "" {
				ch.InMemory = true
				changedChapters = append(changedChapters, ch)
			}
		}
	}

	savedProj, _, err := s.Store.Commit(p, changedChapters, nil)
	if err != nil {
		return QuickSetupMemoryResult{}, err
	}

	// Step 5: Trigger initial reconcile (non-fatal if RR indexing returns a transient error).
	// Cancel any pending debounce timer queued by Step 3-4's Commit so we don't fire twice.
	s.cancelPendingMemoryReconcile(novelID)
	recRes, recErr := s.reconcileNovelMemoryWithConnector(ctx, novelID, targetKB.ID, targetConn.ID, true)
	reconcileStatus := recRes.Status
	reconcileErrMsg := ""
	if recErr != nil {
		reconcileStatus = "error"
		reconcileErrMsg = recErr.Error()
	}

	finalSnap, err := s.Store.Memory(novelID, "")
	if err != nil {
		finalSnap = snap
	}

	return QuickSetupMemoryResult{
		OK:               true,
		KBID:             targetKB.ID,
		KBName:           targetKB.Name,
		KBCreated:        kbCreated,
		ConnectorID:      targetConn.ID,
		ConnectorCreated: connectorCreated,
		MemoryPath:       finalSnap.Path,
		AutoSyncMemory:   savedProj.AutoSyncMemory,
		IncludedChapters: len(changedChapters),
		ReconcileStatus:  reconcileStatus,
		ReconcileJobID:   recRes.JobID,
		ReconcileError:   reconcileErrMsg,
		Project:          savedProj,
		Memory:           finalSnap,
	}, nil
}

// UpdateMemorySettings updates auto_sync_memory and optionally includes all non-empty chapters into memory/.
func (s *Service) UpdateMemorySettings(ctx context.Context, novelID string, req MemorySettingsRequest) (MemorySettingsResult, error) {
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return MemorySettingsResult{}, err
	}
	p := detail.Project
	changed := false
	if req.AutoSyncMemory != nil && p.AutoSyncMemory != *req.AutoSyncMemory {
		p.AutoSyncMemory = *req.AutoSyncMemory
		changed = true
	}
	var changedChapters []model.NovelChapter
	if req.IncludeAllChapters {
		for _, ch := range detail.Chapters {
			if !ch.InMemory && strings.TrimSpace(ch.ContentMD) != "" {
				ch.InMemory = true
				changedChapters = append(changedChapters, ch)
				changed = true
			}
		}
	}
	savedProj := p
	if changed {
		savedProj, _, err = s.Store.Commit(p, changedChapters, nil)
		if err != nil {
			return MemorySettingsResult{}, err
		}
	}
	snap, err := s.Store.Memory(novelID, "")
	if err != nil {
		return MemorySettingsResult{}, err
	}
	return MemorySettingsResult{
		OK:               true,
		AutoSyncMemory:   savedProj.AutoSyncMemory,
		IncludedChapters: len(changedChapters),
		Project:          savedProj,
		Memory:           snap,
	}, nil
}

func findMemoryFolderConnector(connectors []rag.Connector, memoryPath string) (rag.Connector, bool) {
	cleanTarget := filepath.Clean(memoryPath)
	var fallback rag.Connector
	hasFallback := false
	for _, c := range connectors {
		if !strings.EqualFold(strings.TrimSpace(c.Kind), "Folder") {
			continue
		}
		if filepath.Clean(strings.TrimSpace(c.TargetPath)) != cleanTarget {
			continue
		}
		pattern := strings.TrimSpace(c.FilePattern)
		if c.Enabled && (pattern == "*.md" || pattern == "") {
			return c, true
		}
		if !hasFallback {
			fallback = c
			hasFallback = true
		}
	}
	return fallback, hasFallback
}

// ReconcileNovelMemory triggers an incremental ReferenceRAG folder reconciliation for the novel's story_memory KB.
func (s *Service) ReconcileNovelMemory(ctx context.Context, novelID string, allowDeletions bool) (ReconcileResult, error) {
	if s.RAG == nil || !s.RAG.Configured() {
		return ReconcileResult{}, errors.New("ReferenceRAG 未配置或不可用")
	}
	snap, err := s.Store.Memory(novelID, "")
	if err != nil {
		return ReconcileResult{}, err
	}
	if snap.KB == "" {
		return ReconcileResult{Status: "skipped_unbound"}, nil
	}
	connectors, err := s.RAG.ListConnectors(ctx, snap.KB)
	if err != nil {
		return ReconcileResult{}, err
	}
	conn, ok := findMemoryFolderConnector(connectors, snap.Path)
	if !ok || conn.ID == "" {
		return ReconcileResult{}, errors.New("未找到绑定到作品记忆目录的 Folder 连接器")
	}
	return s.reconcileNovelMemoryWithConnector(ctx, novelID, snap.KB, conn.ID, allowDeletions)
}

func (s *Service) reconcileNovelMemoryWithConnector(ctx context.Context, novelID, kbID, connectorID string, allowDeletions bool) (ReconcileResult, error) {
	snap, err := s.Store.Memory(novelID, "")
	if err != nil {
		return ReconcileResult{}, err
	}
	preview, err := s.RAG.PreviewReconciliation(ctx, kbID, connectorID)
	if err != nil {
		return ReconcileResult{}, err
	}
	pending := len(preview.DiskOnly) + len(preview.Modified) + len(preview.ParseFailures) + len(preview.IndexOnly)
	if pending == 0 {
		if snap.KB != "" && snap.Token != "" {
			_, _ = s.Store.Memory(novelID, snap.Token)
		}
		s.RAG.InvalidateCache()
		status := "synced"
		if len(snap.Files) == 0 {
			status = "skipped_empty"
		}
		return ReconcileResult{
			Status:      status,
			KBID:        kbID,
			ConnectorID: connectorID,
		}, nil
	}
	if len(preview.IndexOnly) > 0 && !allowDeletions {
		return ReconcileResult{}, errors.New("对账包含删除项，需确认后执行")
	}
	// Protect against mass deletion if disk scan was incomplete.
	if len(preview.IndexOnly) > 0 && !preview.IsComplete && len(snap.Files) == 0 {
		return ReconcileResult{}, errors.New("目录扫描不完整，已中止自动删除对账")
	}
	confirm := preview.RequiresConfirmation || len(preview.IndexOnly) > 0
	job, err := s.RAG.TriggerSyncJob(ctx, kbID, connectorID, preview.PlanToken, confirm)
	if err != nil {
		return ReconcileResult{}, err
	}
	s.RAG.InvalidateCache()
	status := "queued"
	if job.IsSucceeded() {
		status = "synced"
		if snap.KB != "" && snap.Token != "" {
			_, _ = s.Store.Memory(novelID, snap.Token)
		}
	}
	return ReconcileResult{
		Status:       status,
		KBID:         kbID,
		ConnectorID:  connectorID,
		JobID:        job.ID,
		PendingCount: pending,
	}, nil
}

// --- Per-novel 15s coalesced debounce reconcile scheduler ---

type memoryReconciler struct {
	mu       sync.Mutex
	debounce time.Duration
	timers   map[string]*time.Timer
	running  map[string]bool
	dirty    map[string]bool
	closed   bool
	onDone   func(novelID string, res ReconcileResult, err error)
}

func newMemoryReconciler(debounce time.Duration) *memoryReconciler {
	if debounce <= 0 {
		debounce = DefaultMemoryReconcileDebounce
	}
	return &memoryReconciler{
		debounce: debounce,
		timers:   make(map[string]*time.Timer),
		running:  make(map[string]bool),
		dirty:    make(map[string]bool),
	}
}

// SetMemoryReconcileDebounce overrides the coalescing debounce interval (useful in tests).
func (s *Service) SetMemoryReconcileDebounce(d time.Duration) {
	if s.memorySync == nil || d <= 0 {
		return
	}
	s.memorySync.mu.Lock()
	defer s.memorySync.mu.Unlock()
	s.memorySync.debounce = d
}

// SetMemoryReconcileHook registers an optional completion callback for observability or tests.
func (s *Service) SetMemoryReconcileHook(fn func(novelID string, res ReconcileResult, err error)) {
	if s.memorySync == nil {
		return
	}
	s.memorySync.mu.Lock()
	defer s.memorySync.mu.Unlock()
	s.memorySync.onDone = fn
}

// StopMemoryReconciler cancels all pending debounce timers.
func (s *Service) StopMemoryReconciler() {
	if s.memorySync == nil {
		return
	}
	s.memorySync.mu.Lock()
	defer s.memorySync.mu.Unlock()
	s.memorySync.closed = true
	for id, t := range s.memorySync.timers {
		t.Stop()
		delete(s.memorySync.timers, id)
	}
}

func (s *Service) cancelPendingMemoryReconcile(novelID string) {
	if s == nil || s.memorySync == nil || novelID == "" {
		return
	}
	s.memorySync.mu.Lock()
	defer s.memorySync.mu.Unlock()
	if t, ok := s.memorySync.timers[novelID]; ok {
		t.Stop()
		delete(s.memorySync.timers, novelID)
	}
}

// ScheduleMemoryReconcile schedules or resets the per-novel coalesced debounce timer
// to trigger a ReferenceRAG incremental reconcile after memory/ changes.
func (s *Service) ScheduleMemoryReconcile(novelID string) {
	if s == nil || s.memorySync == nil || strings.TrimSpace(novelID) == "" {
		return
	}
	r := s.memorySync
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	if r.running[novelID] {
		r.dirty[novelID] = true
		return
	}
	if prev, ok := r.timers[novelID]; ok {
		prev.Stop()
	}
	delay := r.debounce
	r.timers[novelID] = time.AfterFunc(delay, func() {
		s.runDebouncedMemoryReconcile(novelID)
	})
}

func (s *Service) runDebouncedMemoryReconcile(novelID string) {
	r := s.memorySync
	if r == nil {
		return
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	delete(r.timers, novelID)
	if r.running[novelID] {
		r.dirty[novelID] = true
		r.mu.Unlock()
		return
	}
	r.running[novelID] = true
	delete(r.dirty, novelID)
	r.mu.Unlock()

	var (
		res ReconcileResult
		err error
		ran bool
	)
	if s.RAG != nil && s.RAG.Configured() && s.Store != nil {
		if detail, gErr := s.Store.GetNovelMeta(novelID); gErr == nil && detail.Project.AutoSyncMemory {
			hasStoryMemory := false
			for _, b := range detail.Project.RAGBindings {
				if b.Role == "story_memory" && strings.TrimSpace(b.KBID) != "" {
					hasStoryMemory = true
					break
				}
			}
			if hasStoryMemory {
				ran = true
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				res, err = s.ReconcileNovelMemory(ctx, novelID, true)
				cancel()
			}
		}
	}

	r.mu.Lock()
	delete(r.running, novelID)
	needReschedule := r.dirty[novelID] && !r.closed
	delete(r.dirty, novelID)
	cb := r.onDone
	r.mu.Unlock()

	if ran && cb != nil {
		cb(novelID, res, err)
	}
	if needReschedule {
		s.ScheduleMemoryReconcile(novelID)
	}
}
