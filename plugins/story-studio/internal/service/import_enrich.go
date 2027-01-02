package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

// ImportEnrichJob status constants.
const (
	ImportEnrichStatusQueued         = "queued"
	ImportEnrichStatusRunning        = "running"
	ImportEnrichStatusReadyForReview = "ready_for_review"
	ImportEnrichStatusPartial        = "partial_enriched"
	ImportEnrichStatusApplied        = "applied"
	ImportEnrichStatusCancelled      = "cancelled"
	ImportEnrichStatusFailed         = "failed"
)

// ImportEnrichChapterItem status constants.
const (
	ImportEnrichItemPending = "pending"
	ImportEnrichItemRunning = "running"
	ImportEnrichItemDone    = "done"
	ImportEnrichItemSkipped = "skipped"
	ImportEnrichItemFailed  = "failed"
)

const (
	defaultEnrichBatchSize       = 12
	minEnrichBatchSize           = 2
	maxEnrichBatchSize           = 20
	maxConcurrentEnrichWorkers   = 2
	maxChapterExcerptForEnrich   = 4000
)

// StartImportEnrichRequest configures an async post-import AI reverse-engineering job.
type StartImportEnrichRequest struct {
	ImportJobID         string   `json:"import_job_id,omitempty"`
	NovelID             string   `json:"novel_id,omitempty"`
	ChapterRange        string   `json:"chapter_range,omitempty"` // "", "all", "1-20", "1,3,5-10"
	ChapterIDs          []string `json:"chapter_ids,omitempty"`
	BatchSize           int      `json:"batch_size,omitempty"`
	SkipExistingSummary bool     `json:"skip_existing_summary,omitempty"`
	GenerateOutline     *bool    `json:"generate_outline,omitempty"`
	GenerateBible       *bool    `json:"generate_bible,omitempty"`
}

// ImportEnrichChapterItem tracks per-chapter summary and beat-sheet extraction state.
type ImportEnrichChapterItem struct {
	ChapterID string `json:"chapter_id"`
	ChapterNo int    `json:"chapter_no"`
	Title     string `json:"title"`
	Status    string `json:"status"` // pending|running|done|skipped|failed
	Summary   string `json:"summary,omitempty"`
	BeatSheet string `json:"beat_sheet,omitempty"`
	Error     string `json:"error,omitempty"`
}

// ImportEnrichMapDigest stores one Map-stage batch summary (volume/stage digest).
type ImportEnrichMapDigest struct {
	BatchIndex  int    `json:"batch_index"`
	FromChapter int    `json:"from_chapter"`
	ToChapter   int    `json:"to_chapter"`
	Digest      string `json:"digest"`
}

// ImportEnrichChapterUpdate describes one proposed chapter summary/beat_sheet update.
type ImportEnrichChapterUpdate struct {
	ChapterID string `json:"chapter_id"`
	ChapterNo int    `json:"chapter_no"`
	Title     string `json:"title"`
	Summary   string `json:"summary"`
	BeatSheet string `json:"beat_sheet"`
}

// ImportEnrichProposal holds the reviewable output of AI reverse-engineering.
// Nothing is written to the novel project or chapters until explicitly reviewed and applied.
type ImportEnrichProposal struct {
	NovelID            string                      `json:"novel_id"`
	BaseRevision       int64                       `json:"base_revision"`
	Premise            string                      `json:"premise,omitempty"`
	StyleGuide         string                      `json:"style_guide,omitempty"`
	OutlineMD          string                      `json:"outline_md,omitempty"`
	Bible              string                      `json:"bible,omitempty"`
	ExistingPremise    string                      `json:"existing_premise,omitempty"`
	ExistingStyleGuide string                      `json:"existing_style_guide,omitempty"`
	ExistingOutlineMD  string                      `json:"existing_outline_md,omitempty"`
	ExistingBible      string                      `json:"existing_bible,omitempty"`
	ChapterUpdates     []ImportEnrichChapterUpdate `json:"chapter_updates,omitempty"`
	ReviewProposal     *Proposal                   `json:"proposal,omitempty"`
}

// ImportEnrichJob represents the full state of an async AI reverse-engineering job.
type ImportEnrichJob struct {
	ID                string                    `json:"id"`
	ImportJobID       string                    `json:"import_job_id,omitempty"`
	NovelID           string                    `json:"novel_id"`
	Status            string                    `json:"status"`
	Phase             string                    `json:"phase"` // queued|chapters|map|reduce|review|applied|cancelled|failed
	BatchSize         int                       `json:"batch_size"`
	GenerateOutline   bool                      `json:"generate_outline"`
	GenerateBible     bool                      `json:"generate_bible"`
	TotalChapters     int                       `json:"total_chapters"`
	CompletedChapters int                       `json:"completed_chapters"`
	FailedChapters    int                       `json:"failed_chapters"`
	Items             []ImportEnrichChapterItem `json:"items"`
	MapDigests        []ImportEnrichMapDigest   `json:"map_digests,omitempty"`
	Proposal          *ImportEnrichProposal     `json:"proposal,omitempty"`
	Error             string                    `json:"error,omitempty"`
	CreatedAt         time.Time                 `json:"created_at"`
	UpdatedAt         time.Time                 `json:"updated_at"`
}

// ApplyImportEnrichRequest controls which parts of the reviewed proposal are committed.
type ApplyImportEnrichRequest struct {
	ExpectedRevision int64    `json:"expected_revision,omitempty"`
	ApplyChapters    *bool    `json:"apply_chapters,omitempty"`    // default true
	ApplyOutline     *bool    `json:"apply_outline,omitempty"`     // default true
	ApplyBible       *bool    `json:"apply_bible,omitempty"`       // default true
	ApplyPremise     *bool    `json:"apply_premise,omitempty"`     // default false unless existing is empty
	ApplyStyleGuide  *bool    `json:"apply_style_guide,omitempty"` // default false unless existing is empty
	MergeMode        string   `json:"merge_mode,omitempty"`        // "replace" (default) | "append"
	OutlineMD        *string  `json:"outline_md,omitempty"`        // optional reviewed override
	Bible            *string  `json:"bible,omitempty"`             // optional reviewed override
	Premise          *string  `json:"premise,omitempty"`
	StyleGuide       *string  `json:"style_guide,omitempty"`
	ChapterIDs       []string `json:"chapter_ids,omitempty"` // optional subset of chapters to apply
}

// ApplyImportEnrichResult returns the atomically committed novel state and updated enrich job.
type ApplyImportEnrichResult struct {
	Project         model.NovelProject   `json:"project"`
	UpdatedChapters []model.NovelChapter `json:"updated_chapters"`
	EnrichJob       *ImportEnrichJob     `json:"enrich_job"`
}

type importEnrichManager struct {
	mu          sync.Mutex
	jobs        map[string]*ImportEnrichJob
	byImportJob map[string]string
	byNovel     map[string]string
	cancels     map[string]context.CancelFunc
	sem         chan struct{}
}

func newImportEnrichManager() *importEnrichManager {
	return &importEnrichManager{
		jobs:        make(map[string]*ImportEnrichJob),
		byImportJob: make(map[string]string),
		byNovel:     make(map[string]string),
		cancels:     make(map[string]context.CancelFunc),
		sem:         make(chan struct{}, maxConcurrentEnrichWorkers),
	}
}

func (s *Service) getEnrichManager() *importEnrichManager {
	s.enrichMu.Lock()
	defer s.enrichMu.Unlock()
	if s.enrichMgr == nil {
		s.enrichMgr = newImportEnrichManager()
	}
	return s.enrichMgr
}

func newEnrichJobID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "enr_" + hex.EncodeToString(b[:])
}

func cloneEnrichJob(j *ImportEnrichJob) *ImportEnrichJob {
	if j == nil {
		return nil
	}
	cp := *j
	if j.Items != nil {
		cp.Items = append([]ImportEnrichChapterItem(nil), j.Items...)
	}
	if j.MapDigests != nil {
		cp.MapDigests = append([]ImportEnrichMapDigest(nil), j.MapDigests...)
	}
	if j.Proposal != nil {
		p := *j.Proposal
		if j.Proposal.ChapterUpdates != nil {
			p.ChapterUpdates = append([]ImportEnrichChapterUpdate(nil), j.Proposal.ChapterUpdates...)
		}
		if j.Proposal.ReviewProposal != nil {
			rp := *j.Proposal.ReviewProposal
			if rp.Chapters != nil {
				rp.Chapters = append([]model.NovelChapter(nil), rp.Chapters...)
			}
			p.ReviewProposal = &rp
		}
		cp.Proposal = &p
	}
	return &cp
}

func (s *Service) enrichJobPath(novelID, enrichID string) string {
	return filepath.Join(s.Store.Dir(), "novels", novelID, ".story-studio", "jobs", enrichID+".json")
}

func (s *Service) saveEnrichJobLocked(job *ImportEnrichJob) error {
	if s.Store == nil || job == nil || strings.TrimSpace(job.NovelID) == "" || strings.TrimSpace(job.ID) == "" {
		return nil
	}
	p := s.enrichJobPath(job.NovelID, job.ID)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(job, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

func (s *Service) loadLatestEnrichJobFromDisk(novelID, importJobID string) (*ImportEnrichJob, error) {
	if s.Store == nil || strings.TrimSpace(novelID) == "" {
		return nil, store.ErrNotFound
	}
	dir := filepath.Join(s.Store.Dir(), "novels", novelID, ".story-studio", "jobs")
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, store.ErrNotFound
		}
		return nil, err
	}
	var matches []*ImportEnrichJob
	for _, e := range entries {
		if e.IsDir() || !strings.HasPrefix(e.Name(), "enr_") || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		raw, rerr := os.ReadFile(filepath.Join(dir, e.Name()))
		if rerr != nil {
			continue
		}
		var j ImportEnrichJob
		if jerr := json.Unmarshal(raw, &j); jerr != nil {
			continue
		}
		if importJobID != "" && j.ImportJobID != importJobID {
			continue
		}
		matches = append(matches, &j)
	}
	if len(matches) == 0 {
		return nil, store.ErrNotFound
	}
	sort.Slice(matches, func(i, k int) bool {
		return matches[i].UpdatedAt.After(matches[k].UpdatedAt)
	})
	return matches[0], nil
}

// selectEnrichChapters selects target chapters by explicit IDs or chapter range expression.
func selectEnrichChapters(all []model.NovelChapter, chapterIDs []string, rangeExpr string) ([]model.NovelChapter, error) {
	if len(all) == 0 {
		return nil, errors.New("invalid: 作品暂无章节可供逆向解析")
	}
	if len(chapterIDs) > 0 {
		want := make(map[string]bool, len(chapterIDs))
		for _, id := range chapterIDs {
			if s := strings.TrimSpace(id); s != "" {
				want[s] = true
			}
		}
		var out []model.NovelChapter
		for _, ch := range all {
			if want[ch.ID] {
				out = append(out, ch)
			}
		}
		if len(out) == 0 {
			return nil, errors.New("invalid: 指定的章节 ID 不存在")
		}
		return out, nil
	}
	expr := strings.TrimSpace(strings.ToLower(rangeExpr))
	if expr == "" || expr == "all" {
		return append([]model.NovelChapter(nil), all...), nil
	}
	if strings.HasPrefix(expr, "first:") {
		n, err := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(expr, "first:")))
		if err != nil || n <= 0 {
			return nil, errors.New("invalid: chapter_range 格式无效")
		}
		if n > len(all) {
			n = len(all)
		}
		return append([]model.NovelChapter(nil), all[:n]...), nil
	}
	wanted := make(map[int]bool)
	for _, part := range strings.Split(strings.ReplaceAll(expr, "，", ","), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		left, right, hasSpan := strings.Cut(part, "-")
		a, err := strconv.Atoi(strings.TrimSpace(left))
		if err != nil || a <= 0 {
			return nil, errors.New("invalid: chapter_range 必须为章号或区间，例如 1-20 或 1,3,5-10")
		}
		b := a
		if hasSpan {
			b, err = strconv.Atoi(strings.TrimSpace(right))
			if err != nil || b < a {
				return nil, errors.New("invalid: chapter_range 区间终点无效")
			}
		}
		for no := a; no <= b; no++ {
			wanted[no] = true
		}
	}
	var out []model.NovelChapter
	for _, ch := range all {
		if wanted[ch.ChapterNo] {
			out = append(out, ch)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("invalid: 指定范围内的章节不存在")
	}
	return out, nil
}

// StartImportEnrich launches an asynchronous post-import AI reverse-engineering job.
// It extracts per-chapter summaries/beat sheets in batches and runs Map-Reduce to
// synthesize a reviewable outline_md + bible Proposal without silently overwriting
// existing author settings.
func (s *Service) StartImportEnrich(ctx context.Context, req StartImportEnrichRequest) (*ImportEnrichJob, error) {
	novelID := strings.TrimSpace(req.NovelID)
	if novelID == "" {
		return nil, errors.New("invalid: novel_id 不能为空")
	}
	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		return nil, err
	}
	selected, err := selectEnrichChapters(detail.Chapters, req.ChapterIDs, req.ChapterRange)
	if err != nil {
		return nil, err
	}

	batchSize := req.BatchSize
	if batchSize <= 0 {
		batchSize = defaultEnrichBatchSize
	}
	if batchSize < minEnrichBatchSize {
		batchSize = minEnrichBatchSize
	}
	if batchSize > maxEnrichBatchSize {
		batchSize = maxEnrichBatchSize
	}
	genOutline := true
	if req.GenerateOutline != nil {
		genOutline = *req.GenerateOutline
	}
	genBible := true
	if req.GenerateBible != nil {
		genBible = *req.GenerateBible
	}

	now := time.Now().UTC()
	items := make([]ImportEnrichChapterItem, 0, len(selected))
	for _, ch := range selected {
		item := ImportEnrichChapterItem{
			ChapterID: ch.ID,
			ChapterNo: ch.ChapterNo,
			Title:     ch.Title,
			Status:    ImportEnrichItemPending,
		}
		if req.SkipExistingSummary && strings.TrimSpace(ch.Summary) != "" && strings.TrimSpace(ch.BeatSheet) != "" {
			item.Status = ImportEnrichItemSkipped
			item.Summary = ch.Summary
			item.BeatSheet = ch.BeatSheet
		}
		items = append(items, item)
	}

	job := &ImportEnrichJob{
		ID:              newEnrichJobID(),
		ImportJobID:     strings.TrimSpace(req.ImportJobID),
		NovelID:         novelID,
		Status:          ImportEnrichStatusQueued,
		Phase:           "queued",
		BatchSize:       batchSize,
		GenerateOutline: genOutline,
		GenerateBible:   genBible,
		TotalChapters:   len(items),
		Items:           items,
		CreatedAt:       now,
		UpdatedAt:       now,
	}

	mgr := s.getEnrichManager()
	mgr.mu.Lock()
	// Prevent two concurrent active enrich jobs on the same novel.
	if prevID, ok := mgr.byNovel[novelID]; ok {
		if prev := mgr.jobs[prevID]; prev != nil && (prev.Status == ImportEnrichStatusQueued || prev.Status == ImportEnrichStatusRunning) {
			mgr.mu.Unlock()
			return nil, &BookLockConflictError{
				NovelID:     novelID,
				ActiveJobID: prev.ID,
				Kind:        "import_enrich",
				Message:     fmt.Sprintf("作品已有正在执行的 AI 逆向解析任务(%s)", prev.ID),
			}
		}
	}
	runCtx, cancel := context.WithCancel(context.Background())
	mgr.jobs[job.ID] = job
	mgr.byNovel[novelID] = job.ID
	if job.ImportJobID != "" {
		mgr.byImportJob[job.ImportJobID] = job.ID
	}
	mgr.cancels[job.ID] = cancel
	_ = s.saveEnrichJobLocked(job)
	snap := cloneEnrichJob(job)
	mgr.mu.Unlock()

	go s.runImportEnrichJob(runCtx, job.ID)
	_ = ctx
	return snap, nil
}

// GetImportEnrichJob looks up an enrich job by enrich job ID, or by importJobID/novelID.
func (s *Service) GetImportEnrichJob(enrichID, importJobID, novelID string) (*ImportEnrichJob, error) {
	mgr := s.getEnrichManager()
	mgr.mu.Lock()
	if enrichID != "" {
		if j, ok := mgr.jobs[enrichID]; ok {
			cp := cloneEnrichJob(j)
			mgr.mu.Unlock()
			return cp, nil
		}
	}
	if importJobID != "" {
		if id, ok := mgr.byImportJob[importJobID]; ok {
			if j, ok := mgr.jobs[id]; ok {
				cp := cloneEnrichJob(j)
				mgr.mu.Unlock()
				return cp, nil
			}
		}
	}
	if novelID != "" {
		if id, ok := mgr.byNovel[novelID]; ok {
			if j, ok := mgr.jobs[id]; ok {
				cp := cloneEnrichJob(j)
				mgr.mu.Unlock()
				return cp, nil
			}
		}
	}
	mgr.mu.Unlock()

	// Fallback to disk persistence if the process restarted.
	if novelID != "" {
		j, err := s.loadLatestEnrichJobFromDisk(novelID, importJobID)
		if err == nil && j != nil {
			mgr.mu.Lock()
			mgr.jobs[j.ID] = j
			mgr.byNovel[novelID] = j.ID
			if j.ImportJobID != "" {
				mgr.byImportJob[j.ImportJobID] = j.ID
			}
			cp := cloneEnrichJob(j)
			mgr.mu.Unlock()
			return cp, nil
		}
	}
	return nil, store.ErrNotFound
}

// CancelImportEnrich cancels a running or queued enrich job.
func (s *Service) CancelImportEnrich(enrichID string) (*ImportEnrichJob, error) {
	mgr := s.getEnrichManager()
	mgr.mu.Lock()
	job, ok := mgr.jobs[enrichID]
	if !ok {
		mgr.mu.Unlock()
		return nil, store.ErrNotFound
	}
	if cancel, ok := mgr.cancels[enrichID]; ok && cancel != nil {
		cancel()
		delete(mgr.cancels, enrichID)
	}
	if job.Status == ImportEnrichStatusQueued || job.Status == ImportEnrichStatusRunning {
		job.Status = ImportEnrichStatusCancelled
		job.Phase = "cancelled"
		job.UpdatedAt = time.Now().UTC()
		_ = s.saveEnrichJobLocked(job)
	}
	cp := cloneEnrichJob(job)
	mgr.mu.Unlock()
	return cp, nil
}

// RetryImportEnrich retries failed/pending chapters in a partial or failed enrich job
// and re-runs the Map-Reduce synthesis.
func (s *Service) RetryImportEnrich(enrichID string) (*ImportEnrichJob, error) {
	mgr := s.getEnrichManager()
	mgr.mu.Lock()
	job, ok := mgr.jobs[enrichID]
	if !ok {
		mgr.mu.Unlock()
		return nil, store.ErrNotFound
	}
	if job.Status == ImportEnrichStatusRunning || job.Status == ImportEnrichStatusQueued {
		cp := cloneEnrichJob(job)
		mgr.mu.Unlock()
		return cp, nil
	}
	for i := range job.Items {
		if job.Items[i].Status == ImportEnrichItemFailed {
			job.Items[i].Status = ImportEnrichItemPending
			job.Items[i].Error = ""
		}
	}
	job.FailedChapters = 0
	job.Error = ""
	job.Status = ImportEnrichStatusQueued
	job.Phase = "queued"
	job.UpdatedAt = time.Now().UTC()
	runCtx, cancel := context.WithCancel(context.Background())
	mgr.cancels[job.ID] = cancel
	_ = s.saveEnrichJobLocked(job)
	cp := cloneEnrichJob(job)
	mgr.mu.Unlock()

	go s.runImportEnrichJob(runCtx, job.ID)
	return cp, nil
}

func (s *Service) runImportEnrichJob(ctx context.Context, enrichID string) {
	mgr := s.getEnrichManager()
	select {
	case mgr.sem <- struct{}{}:
		defer func() { <-mgr.sem }()
	case <-ctx.Done():
		return
	}
	defer func() {
		mgr.mu.Lock()
		delete(mgr.cancels, enrichID)
		mgr.mu.Unlock()
	}()

	mgr.mu.Lock()
	job := mgr.jobs[enrichID]
	if job == nil || job.Status == ImportEnrichStatusCancelled {
		mgr.mu.Unlock()
		return
	}
	job.Status = ImportEnrichStatusRunning
	job.Phase = "chapters"
	job.UpdatedAt = time.Now().UTC()
	_ = s.saveEnrichJobLocked(job)
	novelID := job.NovelID
	batchSize := job.BatchSize
	genOutline := job.GenerateOutline
	genBible := job.GenerateBible
	mgr.mu.Unlock()

	detail, err := s.Store.GetNovel(novelID)
	if err != nil {
		s.failEnrichJob(enrichID, "加载作品失败: "+err.Error())
		return
	}
	chapterByID := make(map[string]model.NovelChapter, len(detail.Chapters))
	for _, ch := range detail.Chapters {
		chapterByID[ch.ID] = ch
	}

	// Step 1: Per-chapter summary & beat_sheet extraction (concurrency=1, persisted per chapter).
	for idx := 0; ; idx++ {
		if ctx.Err() != nil {
			s.markEnrichCancelled(enrichID)
			return
		}
		mgr.mu.Lock()
		job := mgr.jobs[enrichID]
		if job == nil || job.Status == ImportEnrichStatusCancelled || idx >= len(job.Items) {
			mgr.mu.Unlock()
			break
		}
		item := job.Items[idx]
		if item.Status == ImportEnrichItemDone || item.Status == ImportEnrichItemSkipped {
			mgr.mu.Unlock()
			continue
		}
		job.Items[idx].Status = ImportEnrichItemRunning
		job.UpdatedAt = time.Now().UTC()
		mgr.mu.Unlock()

		ch, ok := chapterByID[item.ChapterID]
		if !ok {
			mgr.mu.Lock()
			if j := mgr.jobs[enrichID]; j != nil && idx < len(j.Items) {
				j.Items[idx].Status = ImportEnrichItemFailed
				j.Items[idx].Error = "章节不存在"
				recountEnrichJobLocked(j)
				_ = s.saveEnrichJobLocked(j)
			}
			mgr.mu.Unlock()
			continue
		}

		summary, beatSheet, cerr := s.extractChapterSummaryAndBeat(ctx, detail.Project.Title, ch)
		if ctx.Err() != nil {
			s.markEnrichCancelled(enrichID)
			return
		}
		mgr.mu.Lock()
		if j := mgr.jobs[enrichID]; j != nil && idx < len(j.Items) {
			if cerr != nil {
				j.Items[idx].Status = ImportEnrichItemFailed
				j.Items[idx].Error = cerr.Error()
			} else {
				j.Items[idx].Status = ImportEnrichItemDone
				j.Items[idx].Summary = summary
				j.Items[idx].BeatSheet = beatSheet
				j.Items[idx].Error = ""
			}
			recountEnrichJobLocked(j)
			j.UpdatedAt = time.Now().UTC()
			_ = s.saveEnrichJobLocked(j)
		}
		mgr.mu.Unlock()
	}

	// Collect completed/skipped items for Map-Reduce.
	mgr.mu.Lock()
	job = mgr.jobs[enrichID]
	if job == nil || job.Status == ImportEnrichStatusCancelled {
		mgr.mu.Unlock()
		return
	}
	recountEnrichJobLocked(job)
	var readyItems []ImportEnrichChapterItem
	for _, it := range job.Items {
		if (it.Status == ImportEnrichItemDone || it.Status == ImportEnrichItemSkipped) && (strings.TrimSpace(it.Summary) != "" || strings.TrimSpace(it.BeatSheet) != "") {
			readyItems = append(readyItems, it)
		}
	}
	failedCount := job.FailedChapters
	mgr.mu.Unlock()

	if len(readyItems) == 0 {
		s.failEnrichJob(enrichID, "所有章节摘要提取均失败，请检查模型配置后重试")
		return
	}

	// Step 2 (Map): Group chapter summaries into batches of batchSize and synthesize volume/stage digests.
	var digests []ImportEnrichMapDigest
	if genOutline || genBible {
		mgr.mu.Lock()
		if j := mgr.jobs[enrichID]; j != nil {
			j.Phase = "map"
			j.MapDigests = nil
			j.UpdatedAt = time.Now().UTC()
			_ = s.saveEnrichJobLocked(j)
		}
		mgr.mu.Unlock()

		for start := 0; start < len(readyItems); start += batchSize {
			if ctx.Err() != nil {
				s.markEnrichCancelled(enrichID)
				return
			}
			end := min(start+batchSize, len(readyItems))
			batch := readyItems[start:end]
			digestText, merr := s.mapChapterBatchDigest(ctx, detail.Project.Title, len(digests)+1, batch)
			if merr != nil {
				if ctx.Err() != nil {
					s.markEnrichCancelled(enrichID)
					return
				}
				// Graceful degradation: fall back to concatenating chapter summaries for this batch.
				digestText = fallbackBatchDigest(batch)
			}
			d := ImportEnrichMapDigest{
				BatchIndex:  len(digests) + 1,
				FromChapter: batch[0].ChapterNo,
				ToChapter:   batch[len(batch)-1].ChapterNo,
				Digest:      digestText,
			}
			digests = append(digests, d)
			mgr.mu.Lock()
			if j := mgr.jobs[enrichID]; j != nil {
				j.MapDigests = append([]ImportEnrichMapDigest(nil), digests...)
				j.UpdatedAt = time.Now().UTC()
				_ = s.saveEnrichJobLocked(j)
			}
			mgr.mu.Unlock()
		}
	}

	// Step 3 (Reduce): Synthesize outline_md & bible (characters, world, foreshadowing) into a reviewable Proposal.
	var reduced reducedEnrichOutput
	if genOutline || genBible {
		if ctx.Err() != nil {
			s.markEnrichCancelled(enrichID)
			return
		}
		mgr.mu.Lock()
		if j := mgr.jobs[enrichID]; j != nil {
			j.Phase = "reduce"
			j.UpdatedAt = time.Now().UTC()
			_ = s.saveEnrichJobLocked(j)
		}
		mgr.mu.Unlock()

		var rerr error
		reduced, rerr = s.reduceDigestsToSettings(ctx, detail.Project, digests, genOutline, genBible)
		if rerr != nil {
			if ctx.Err() != nil {
				s.markEnrichCancelled(enrichID)
				return
			}
			s.failEnrichJob(enrichID, "Map-Reduce 归并设定失败: "+rerr.Error())
			return
		}
	}

	// Build reviewable Proposal snapshot (never mutates store before explicit user apply).
	latest, err := s.Store.GetNovel(novelID)
	if err != nil {
		latest = detail
	}
	chUpdates := make([]ImportEnrichChapterUpdate, 0, len(readyItems))
	proposedChapters := make([]model.NovelChapter, 0, len(readyItems))
	latestByID := make(map[string]model.NovelChapter, len(latest.Chapters))
	for _, ch := range latest.Chapters {
		latestByID[ch.ID] = ch
	}
	for _, it := range readyItems {
		if it.Status == ImportEnrichItemSkipped {
			continue
		}
		chUpdates = append(chUpdates, ImportEnrichChapterUpdate{
			ChapterID: it.ChapterID,
			ChapterNo: it.ChapterNo,
			Title:     it.Title,
			Summary:   it.Summary,
			BeatSheet: it.BeatSheet,
		})
		if cur, ok := latestByID[it.ChapterID]; ok {
			cur.Summary = it.Summary
			cur.BeatSheet = it.BeatSheet
			cur.SummaryStale = false
			proposedChapters = append(proposedChapters, cur)
		}
	}

	proposedProj := latest.Project
	if genOutline && strings.TrimSpace(reduced.OutlineMD) != "" {
		proposedProj.OutlineMD = strings.TrimSpace(reduced.OutlineMD)
	}
	if genBible && strings.TrimSpace(reduced.Bible) != "" {
		proposedProj.Bible = strings.TrimSpace(reduced.Bible)
	}
	if strings.TrimSpace(reduced.Premise) != "" && strings.TrimSpace(proposedProj.Premise) == "" {
		proposedProj.Premise = strings.TrimSpace(reduced.Premise)
	}
	if strings.TrimSpace(reduced.StyleGuide) != "" && strings.TrimSpace(proposedProj.StyleGuide) == "" {
		proposedProj.StyleGuide = strings.TrimSpace(reduced.StyleGuide)
	}

	proposal := &ImportEnrichProposal{
		NovelID:            latest.Project.ID,
		BaseRevision:       latest.Project.Revision,
		Premise:            strings.TrimSpace(reduced.Premise),
		StyleGuide:         strings.TrimSpace(reduced.StyleGuide),
		OutlineMD:          strings.TrimSpace(reduced.OutlineMD),
		Bible:              strings.TrimSpace(reduced.Bible),
		ExistingPremise:    latest.Project.Premise,
		ExistingStyleGuide: latest.Project.StyleGuide,
		ExistingOutlineMD:  latest.Project.OutlineMD,
		ExistingBible:      latest.Project.Bible,
		ChapterUpdates:     chUpdates,
		ReviewProposal: &Proposal{
			Sources:  store.Sources{},
			Project:  proposedProj,
			Chapters: proposedChapters,
			Answer:   fmt.Sprintf("AI 逆向解析完成：已提取 %d 章摘要/细纲并反推总纲与设定集，请审阅确认后应用（不会自动覆盖您已有的设定）。", len(chUpdates)),
		},
	}

	mgr.mu.Lock()
	if j := mgr.jobs[enrichID]; j != nil && j.Status != ImportEnrichStatusCancelled {
		j.Proposal = proposal
		j.Phase = "review"
		if failedCount > 0 {
			j.Status = ImportEnrichStatusPartial
		} else {
			j.Status = ImportEnrichStatusReadyForReview
		}
		j.UpdatedAt = time.Now().UTC()
		_ = s.saveEnrichJobLocked(j)
	}
	mgr.mu.Unlock()
}

func recountEnrichJobLocked(j *ImportEnrichJob) {
	completed, failed := 0, 0
	for _, it := range j.Items {
		switch it.Status {
		case ImportEnrichItemDone, ImportEnrichItemSkipped:
			completed++
		case ImportEnrichItemFailed:
			failed++
		}
	}
	j.CompletedChapters = completed
	j.FailedChapters = failed
}

func (s *Service) failEnrichJob(enrichID, msg string) {
	mgr := s.getEnrichManager()
	mgr.mu.Lock()
	if j := mgr.jobs[enrichID]; j != nil && j.Status != ImportEnrichStatusCancelled {
		j.Status = ImportEnrichStatusFailed
		j.Phase = "failed"
		j.Error = msg
		j.UpdatedAt = time.Now().UTC()
		_ = s.saveEnrichJobLocked(j)
	}
	mgr.mu.Unlock()
}

func (s *Service) markEnrichCancelled(enrichID string) {
	mgr := s.getEnrichManager()
	mgr.mu.Lock()
	if j := mgr.jobs[enrichID]; j != nil {
		j.Status = ImportEnrichStatusCancelled
		j.Phase = "cancelled"
		j.UpdatedAt = time.Now().UTC()
		_ = s.saveEnrichJobLocked(j)
	}
	mgr.mu.Unlock()
}

type chapterExtractResp struct {
	Summary   string `json:"summary"`
	BeatSheet string `json:"beat_sheet"`
}

func (s *Service) extractChapterSummaryAndBeat(ctx context.Context, novelTitle string, ch model.NovelChapter) (string, string, error) {
	sys := `你是专业小说逆向解析编辑。请阅读给定章节正文，严格输出 JSON 对象（不要输出额外说明）：
{"summary":"不超过200字的章节剧情摘要，包含核心事件与结果","beat_sheet":"结构化节拍细纲（时间/地点、出场人物、核心冲突、关键伏笔）"}`
	body := trimRunes(ch.ContentMD, maxChapterExcerptForEnrich)
	user := fmt.Sprintf("作品：《%s》\n第%d章《%s》\n正文：\n%s", novelTitle, ch.ChapterNo, ch.Title, body)
	raw, err := s.complete(ctx, messages(sys, user), 600, nil)
	if err != nil {
		return "", "", err
	}
	var parsed chapterExtractResp
	if err := json.Unmarshal([]byte(extractJSONPayload(raw)), &parsed); err == nil && (strings.TrimSpace(parsed.Summary) != "" || strings.TrimSpace(parsed.BeatSheet) != "") {
		sum := trimRunes(strings.TrimSpace(parsed.Summary), 220)
		beat := strings.TrimSpace(parsed.BeatSheet)
		if sum == "" {
			sum = trimRunes(beat, 200)
		}
		if beat == "" {
			beat = sum
		}
		return sum, beat, nil
	}
	// Graceful fallback if LLM replied with plain text.
	clean := strings.TrimSpace(raw)
	if clean == "" {
		return "", "", errors.New("模型返回空摘要")
	}
	return trimRunes(clean, 200), clean, nil
}

func (s *Service) mapChapterBatchDigest(ctx context.Context, novelTitle string, batchIdx int, batch []ImportEnrichChapterItem) (string, error) {
	sys := `你是小说结构分析师（Map 阶段）。请将以下连续章节的摘要与细纲归并为一份紧凑的「阶段提要」（400字以内），保留：
1. 本阶段主线推进与转折；
2. 重要人物登场与关系变化；
3. 世界观规则/势力线索；
4. 埋设或回收的伏笔。直接输出提要正文，不要寒暄。`
	var sb strings.Builder
	fmt.Fprintf(&sb, "作品：《%s》第 %d 批次（第%d章 - 第%d章）：\n", novelTitle, batchIdx, batch[0].ChapterNo, batch[len(batch)-1].ChapterNo)
	for _, it := range batch {
		fmt.Fprintf(&sb, "- 第%d章《%s》｜摘要：%s｜细纲：%s\n", it.ChapterNo, it.Title, trimRunes(it.Summary, 220), trimRunes(it.BeatSheet, 260))
	}
	raw, err := s.complete(ctx, messages(sys, sb.String()), 900, nil)
	if err != nil {
		return "", err
	}
	out := strings.TrimSpace(raw)
	if out == "" {
		return fallbackBatchDigest(batch), nil
	}
	return out, nil
}

func fallbackBatchDigest(batch []ImportEnrichChapterItem) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "第%d-%d章阶段摘要：", batch[0].ChapterNo, batch[len(batch)-1].ChapterNo)
	for _, it := range batch {
		fmt.Fprintf(&sb, "第%d章《%s》%s；", it.ChapterNo, it.Title, trimRunes(it.Summary, 80))
	}
	return sb.String()
}

type reducedEnrichOutput struct {
	Premise    string `json:"premise"`
	StyleGuide string `json:"style_guide"`
	OutlineMD  string `json:"outline_md"`
	Bible      string `json:"bible"`
}

func (s *Service) reduceDigestsToSettings(ctx context.Context, proj model.NovelProject, digests []ImportEnrichMapDigest, genOutline, genBible bool) (reducedEnrichOutput, error) {
	sys := `你是资深小说总编（Reduce 阶段）。请根据各阶段提要反推整部作品的结构化设定，严格返回 JSON 对象（不要在 JSON 外输出多余内容）：
{
  "premise": "一句话或一段作品简介",
  "style_guide": "叙事风格与文风特征",
  "outline_md": "Markdown 格式全书总纲（分阶段脉络与核心冲突）",
  "bible": "Markdown 格式设定集，必须分节包含：## 核心人物、## 世界观与规则、## 伏笔与暗线"
}`
	var sb strings.Builder
	fmt.Fprintf(&sb, "作品标题：《%s》\n", proj.Title)
	if strings.TrimSpace(proj.Premise) != "" {
		fmt.Fprintf(&sb, "已有简介参考：%s\n", trimRunes(proj.Premise, 240))
	}
	sb.WriteString("\n各阶段提要（Map 归并结果）：\n")
	for _, d := range digests {
		fmt.Fprintf(&sb, "### 阶段 %d（第%d-%d章）\n%s\n\n", d.BatchIndex, d.FromChapter, d.ToChapter, d.Digest)
	}
	raw, err := s.complete(ctx, messages(sys, sb.String()), 1800, nil)
	if err != nil {
		return reducedEnrichOutput{}, err
	}
	var out reducedEnrichOutput
	if err := json.Unmarshal([]byte(extractJSONPayload(raw)), &out); err != nil {
		// Graceful fallback if model didn't wrap as strict JSON.
		clean := strings.TrimSpace(raw)
		if clean == "" {
			return reducedEnrichOutput{}, errors.New("模型返回空的归并设定")
		}
		if genOutline {
			out.OutlineMD = clean
		}
		if genBible {
			out.Bible = clean
		}
	}
	if !genOutline {
		out.OutlineMD = ""
	}
	if !genBible {
		out.Bible = ""
	}
	return out, nil
}

// ApplyImportEnrich commits the user-reviewed Proposal atomically via CommitReviewed.
func (s *Service) ApplyImportEnrich(enrichID string, req ApplyImportEnrichRequest) (ApplyImportEnrichResult, error) {
	mgr := s.getEnrichManager()
	mgr.mu.Lock()
	job, ok := mgr.jobs[enrichID]
	if !ok || job == nil {
		mgr.mu.Unlock()
		return ApplyImportEnrichResult{}, store.ErrNotFound
	}
	if job.Proposal == nil {
		mgr.mu.Unlock()
		return ApplyImportEnrichResult{}, errors.New("invalid: 逆向解析尚未产出可审阅提案")
	}
	if job.Status != ImportEnrichStatusReadyForReview && job.Status != ImportEnrichStatusPartial {
		mgr.mu.Unlock()
		return ApplyImportEnrichResult{}, fmt.Errorf("invalid: 当前状态(%s)不可应用提案", job.Status)
	}
	snap := cloneEnrichJob(job)
	mgr.mu.Unlock()

	detail, err := s.Store.GetNovel(snap.NovelID)
	if err != nil {
		return ApplyImportEnrichResult{}, err
	}
	if req.ExpectedRevision > 0 && detail.Project.Revision != req.ExpectedRevision {
		return ApplyImportEnrichResult{}, store.ErrConflict
	}

	applyChapters := true
	if req.ApplyChapters != nil {
		applyChapters = *req.ApplyChapters
	}
	applyOutline := true
	if req.ApplyOutline != nil {
		applyOutline = *req.ApplyOutline
	}
	applyBible := true
	if req.ApplyBible != nil {
		applyBible = *req.ApplyBible
	}
	applyPremise := strings.TrimSpace(detail.Project.Premise) == ""
	if req.ApplyPremise != nil {
		applyPremise = *req.ApplyPremise
	}
	applyStyle := strings.TrimSpace(detail.Project.StyleGuide) == ""
	if req.ApplyStyleGuide != nil {
		applyStyle = *req.ApplyStyleGuide
	}
	appendMode := strings.EqualFold(strings.TrimSpace(req.MergeMode), "append")

	mergeField := func(existing, incoming string) string {
		incoming = strings.TrimSpace(incoming)
		if incoming == "" {
			return existing
		}
		if appendMode && strings.TrimSpace(existing) != "" {
			return strings.TrimSpace(existing) + "\n\n---\n\n" + incoming
		}
		return incoming
	}

	proj := detail.Project
	prop := snap.Proposal
	if applyOutline {
		val := prop.OutlineMD
		if req.OutlineMD != nil {
			val = *req.OutlineMD
		}
		proj.OutlineMD = mergeField(proj.OutlineMD, val)
	}
	if applyBible {
		val := prop.Bible
		if req.Bible != nil {
			val = *req.Bible
		}
		proj.Bible = mergeField(proj.Bible, val)
	}
	if applyPremise {
		val := prop.Premise
		if req.Premise != nil {
			val = *req.Premise
		}
		proj.Premise = mergeField(proj.Premise, val)
	}
	if applyStyle {
		val := prop.StyleGuide
		if req.StyleGuide != nil {
			val = *req.StyleGuide
		}
		proj.StyleGuide = mergeField(proj.StyleGuide, val)
	}

	var changedChapters []model.NovelChapter
	if applyChapters && len(prop.ChapterUpdates) > 0 {
		allowSet := map[string]bool{}
		for _, id := range req.ChapterIDs {
			if s := strings.TrimSpace(id); s != "" {
				allowSet[s] = true
			}
		}
		byID := make(map[string]model.NovelChapter, len(detail.Chapters))
		for _, ch := range detail.Chapters {
			byID[ch.ID] = ch
		}
		for _, upd := range prop.ChapterUpdates {
			if len(allowSet) > 0 && !allowSet[upd.ChapterID] {
				continue
			}
			ch, exists := byID[upd.ChapterID]
			if !exists {
				continue
			}
			if strings.TrimSpace(upd.Summary) != "" {
				ch.Summary = upd.Summary
				ch.SummaryStale = false
			}
			if strings.TrimSpace(upd.BeatSheet) != "" {
				ch.BeatSheet = upd.BeatSheet
			}
			changedChapters = append(changedChapters, ch)
		}
	}

	savedProj, savedChs, err := s.Store.CommitReviewed(proj, changedChapters, nil, store.Sources{})
	if err != nil {
		return ApplyImportEnrichResult{}, err
	}

	mgr.mu.Lock()
	if j := mgr.jobs[enrichID]; j != nil {
		j.Status = ImportEnrichStatusApplied
		j.Phase = "applied"
		j.UpdatedAt = time.Now().UTC()
		_ = s.saveEnrichJobLocked(j)
		snap = cloneEnrichJob(j)
	}
	mgr.mu.Unlock()

	return ApplyImportEnrichResult{
		Project:         savedProj,
		UpdatedChapters: savedChs,
		EnrichJob:       snap,
	}, nil
}
