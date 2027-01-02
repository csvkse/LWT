package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

const (
	maxConcurrentRewriteWorkers = 2
	longChapterThresholdRunes   = 6000
	longChapterSegmentMinRunes  = 2500
	longChapterSegmentMaxRunes  = 3500
	maxBatchRewriteChapters     = 50
)

// BookLease represents an exclusive mutation lease held on a novel project.
type BookLease struct {
	NovelID    string    `json:"novel_id"`
	LeaseID    string    `json:"lease_id"`
	Kind       string    `json:"kind"`
	AcquiredAt time.Time `json:"acquired_at"`
}

// BookMutationLock enforces at-most-one active write/rewrite job per novel ID.
type BookMutationLock struct {
	mu     sync.Mutex
	leases map[string]BookLease
}

// NewBookMutationLock creates a new per-novel exclusive lease manager.
func NewBookMutationLock() *BookMutationLock {
	return &BookMutationLock{leases: make(map[string]BookLease)}
}

// Acquire grants an exclusive lease on novelID for leaseID. Re-acquiring with the
// same leaseID is idempotent. A competing leaseID returns *BookLockConflictError.
func (l *BookMutationLock) Acquire(novelID, leaseID, kind string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if cur, ok := l.leases[novelID]; ok {
		if cur.LeaseID == leaseID {
			return nil
		}
		return &BookLockConflictError{
			NovelID:     novelID,
			ActiveJobID: cur.LeaseID,
			Kind:        cur.Kind,
			Message:     fmt.Sprintf("作品已有活跃的写作业(%s)，请等待完成或取消后再试", cur.LeaseID),
		}
	}
	l.leases[novelID] = BookLease{
		NovelID:    novelID,
		LeaseID:    leaseID,
		Kind:       kind,
		AcquiredAt: time.Now().UTC(),
	}
	return nil
}

// Release releases the lease on novelID if currently held by leaseID.
func (l *BookMutationLock) Release(novelID, leaseID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if cur, ok := l.leases[novelID]; ok && (leaseID == "" || cur.LeaseID == leaseID) {
		delete(l.leases, novelID)
	}
}

// Active returns the currently active lease for novelID, if any.
func (l *BookMutationLock) Active(novelID string) (BookLease, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	cur, ok := l.leases[novelID]
	return cur, ok
}

// BookLockConflictError is returned (mapped to HTTP 409) when a novel already
// has an active mutation lease or unfinished batch rewrite job.
type BookLockConflictError struct {
	NovelID     string
	ActiveJobID string
	Kind        string
	Message     string
}

func (e *BookLockConflictError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return "作品已有活跃的批量重写作业"
}

func (e *BookLockConflictError) Unwrap() error { return store.ErrConflict }

// RewriteConflictError is returned (mapped to HTTP 409) when one or more chapters
// changed on disk since the rewrite job captured their baseline revision/hash.
type RewriteConflictError struct {
	NovelID   string
	JobID     string
	Conflicts []model.RewriteConflictChapter
	Message   string
}

func (e *RewriteConflictError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return "部分章节在重写期间已被手动修改，请先处理三方冲突"
}

func (e *RewriteConflictError) Unwrap() error { return store.ErrConflict }

// CreateRewriteJobRequest configures a multi-chapter batch rewrite job.
type CreateRewriteJobRequest struct {
	Revision            int64             `json:"revision"`
	ChapterIDs          []string          `json:"chapter_ids"`
	ReviewPolicy        string            `json:"review_policy,omitempty"` // auto_stage_all | step_by_step | review_each
	Presets             []string          `json:"presets,omitempty"`
	GlobalInstruction   string            `json:"global_instruction,omitempty"`
	PreserveConstraints string            `json:"preserve_constraints,omitempty"`
	TargetWords         int               `json:"target_words,omitempty"`
	UseNextAnchor       bool              `json:"use_next_anchor,omitempty"`
	AutoSummary         bool              `json:"auto_summary,omitempty"`
	ChapterNotes        map[string]string `json:"chapter_notes,omitempty"`
}

// RetryRewriteChapterRequest customizes a single-chapter retry within a batch job.
type RetryRewriteChapterRequest struct {
	ChapterNote *string  `json:"chapter_note,omitempty"`
	Presets     []string `json:"presets,omitempty"`
}

// ApplyRewriteJobRequest selects chapters to commit atomically via CommitReviewed.
type ApplyRewriteJobRequest struct {
	ChapterIDs   []string          `json:"chapter_ids,omitempty"`
	ForceResolve map[string]string `json:"force_resolve,omitempty"` // chId -> "candidate" | "keep_current"
}

// ApplyRewriteJobResult bundles the updated job and committed novel revision.
type ApplyRewriteJobResult struct {
	Job                model.RewriteJob     `json:"job"`
	Project            model.NovelProject   `json:"project"`
	Chapters           []model.NovelChapter `json:"chapters"`
	AffectedRPSessions []string             `json:"affected_rp_sessions,omitempty"`
}

// RewriteJobEvent is pushed over SSE to subscribers watching a rewrite job.
type RewriteJobEvent struct {
	Event string `json:"event"`
	Data  any    `json:"data"`
}

type rewriteRun struct {
	cancel   context.CancelFunc
	done     chan struct{}
	mu       sync.Mutex
	paused   bool
	canceled bool
}

func (r *rewriteRun) requestPause() {
	r.mu.Lock()
	r.paused = true
	cancel := r.cancel
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (r *rewriteRun) requestCancel() {
	r.mu.Lock()
	r.canceled = true
	cancel := r.cancel
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (r *rewriteRun) isPaused() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.paused
}

func (r *rewriteRun) isCanceled() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.canceled
}

type rewriteJobManager struct {
	bookLock  *BookMutationLock
	workerSem chan struct{}
	createMu  sync.Mutex

	mu   sync.Mutex
	runs map[string]*rewriteRun
	subs map[string]map[chan RewriteJobEvent]struct{}
}

func newRewriteJobManager() *rewriteJobManager {
	return &rewriteJobManager{
		bookLock:  NewBookMutationLock(),
		workerSem: make(chan struct{}, maxConcurrentRewriteWorkers),
		runs:      make(map[string]*rewriteRun),
		subs:      make(map[string]map[chan RewriteJobEvent]struct{}),
	}
}

func (s *Service) rewriteManager() *rewriteJobManager {
	s.rewriteMu.Lock()
	defer s.rewriteMu.Unlock()
	if s.rewriteMgr == nil {
		s.rewriteMgr = newRewriteJobManager()
	}
	return s.rewriteMgr
}

// BookLock exposes the per-novel BookMutationLock for cross-workflow coordination.
func (s *Service) BookLock() *BookMutationLock {
	return s.rewriteManager().bookLock
}

// SubscribeRewriteJob registers an SSE listener for events of jobID.
func (s *Service) SubscribeRewriteJob(jobID string) (<-chan RewriteJobEvent, func()) {
	mgr := s.rewriteManager()
	ch := make(chan RewriteJobEvent, 256)
	mgr.mu.Lock()
	if mgr.subs[jobID] == nil {
		mgr.subs[jobID] = make(map[chan RewriteJobEvent]struct{})
	}
	mgr.subs[jobID][ch] = struct{}{}
	mgr.mu.Unlock()
	return ch, func() {
		mgr.mu.Lock()
		if set := mgr.subs[jobID]; set != nil {
			delete(set, ch)
			if len(set) == 0 {
				delete(mgr.subs, jobID)
			}
		}
		mgr.mu.Unlock()
	}
}

func (s *Service) emitRewriteEvent(jobID, event string, data any) {
	mgr := s.rewriteManager()
	ev := RewriteJobEvent{Event: event, Data: data}
	mgr.mu.Lock()
	var targets []chan RewriteJobEvent
	for ch := range mgr.subs[jobID] {
		targets = append(targets, ch)
	}
	mgr.mu.Unlock()
	for _, ch := range targets {
		select {
		case ch <- ev:
		default:
			// Drop delta bursts on slow consumers without blocking worker progress.
		}
	}
}

// IsRewriteJobWorkerActive reports whether a background goroutine is currently executing jobID.
func (s *Service) IsRewriteJobWorkerActive(jobID string) bool {
	mgr := s.rewriteManager()
	mgr.mu.Lock()
	_, ok := mgr.runs[jobID]
	mgr.mu.Unlock()
	return ok
}

// CloseRewriteJobs cancels all active rewrite workers and waits for them to exit cleanly.
func (s *Service) CloseRewriteJobs() {
	mgr := s.rewriteManager()
	mgr.mu.Lock()
	runs := make([]*rewriteRun, 0, len(mgr.runs))
	for _, r := range mgr.runs {
		runs = append(runs, r)
	}
	mgr.mu.Unlock()
	for _, r := range runs {
		r.requestPause()
	}
	for _, r := range runs {
		<-r.done
	}
}

func normalizeReviewPolicy(raw string) (string, error) {
	p := strings.ToLower(strings.TrimSpace(raw))
	switch p {
	case "", model.RewritePolicyAutoStageAll:
		return model.RewritePolicyAutoStageAll, nil
	case model.RewritePolicyStepByStep:
		return model.RewritePolicyStepByStep, nil
	case model.RewritePolicyReviewEach:
		return model.RewritePolicyReviewEach, nil
	default:
		return "", fmt.Errorf("invalid: 不支持的审阅策略 %q（仅支持 auto_stage_all / step_by_step / review_each）", raw)
	}
}

// CreateRewriteJob validates inputs, acquires BookMutationLock, persists job.json
// and per-chapter baselines under .story-studio/jobs/<jobId>/, and starts the serial worker.
func (s *Service) CreateRewriteJob(_ context.Context, novelID string, req CreateRewriteJobRequest) (model.RewriteJob, error) {
	if len(req.ChapterIDs) == 0 {
		return model.RewriteJob{}, errors.New("invalid: 请至少选择一个要重写的章节")
	}
	policy, err := normalizeReviewPolicy(req.ReviewPolicy)
	if err != nil {
		return model.RewriteJob{}, err
	}

	mgr := s.rewriteManager()
	mgr.createMu.Lock()
	defer mgr.createMu.Unlock()

	d, err := s.Store.GetNovel(novelID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	if req.Revision > 0 && req.Revision != d.Project.Revision {
		return model.RewriteJob{}, store.ErrConflict
	}

	// Ensure no active persisted rewrite job already exists for this novel
	// (protects across restarts when in-memory BookMutationLock started empty).
	existing, err := s.Store.ListRewriteJobs(novelID, 0)
	if err != nil {
		return model.RewriteJob{}, err
	}
	for _, ej := range existing {
		if !ej.IsTerminal() {
			return model.RewriteJob{}, &BookLockConflictError{
				NovelID:     novelID,
				ActiveJobID: ej.ID,
				Kind:        "rewrite_job",
				Message:     fmt.Sprintf("作品已有未结束的批量重写作业(%s，状态: %s)，请先完成、取消或删除后再创建新作业", ej.ID, ej.Status),
			}
		}
	}

	wanted := make(map[string]bool, len(req.ChapterIDs))
	for _, id := range req.ChapterIDs {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" {
			wanted[trimmed] = true
		}
	}
	if len(wanted) == 0 {
		return model.RewriteJob{}, errors.New("invalid: 请至少选择一个有效章节")
	}
	if len(wanted) > maxBatchRewriteChapters {
		return model.RewriteJob{}, fmt.Errorf("invalid: 单次批量重写最多支持 %d 章", maxBatchRewriteChapters)
	}

	// Order target chapters by manuscript order (ChapterNo ascending) so serial
	// relay always flows forward from chapter N-1 to chapter N.
	var targetChapters []model.NovelChapter
	for _, ch := range d.Chapters {
		if wanted[ch.ID] {
			if strings.TrimSpace(ch.ContentMD) == "" {
				return model.RewriteJob{}, fmt.Errorf("invalid: 第%d章《%s》正文为空，无法重写", ch.ChapterNo, ch.Title)
			}
			targetChapters = append(targetChapters, ch)
			delete(wanted, ch.ID)
		}
	}
	if len(wanted) > 0 {
		return model.RewriteJob{}, store.ErrNotFound
	}

	jobID := store.NewID("rwjob")
	if err := mgr.bookLock.Acquire(novelID, jobID, "rewrite_job"); err != nil {
		return model.RewriteJob{}, err
	}

	targetWords := req.TargetWords
	if targetWords > 0 {
		targetWords = min(max(targetWords, 500), 8000)
	}

	items := make([]model.RewriteChapterItem, 0, len(targetChapters))
	for _, ch := range targetChapters {
		note := ""
		if req.ChapterNotes != nil {
			note = strings.TrimSpace(req.ChapterNotes[ch.ID])
		}
		if err := s.Store.SaveRewriteBaseline(novelID, jobID, ch.ID, ch.ContentMD); err != nil {
			mgr.bookLock.Release(novelID, jobID)
			_ = s.Store.DeleteRewriteJob(novelID, jobID)
			return model.RewriteJob{}, err
		}
		items = append(items, model.RewriteChapterItem{
			ChapterID:    ch.ID,
			ChapterNo:    ch.ChapterNo,
			Title:        ch.Title,
			BaseRevision: ch.Revision,
			BaseBodyHash: ch.BodyHash,
			Status:       model.RewriteItemPending,
			ChapterNote:  note,
		})
	}

	job := model.RewriteJob{
		ID:                  jobID,
		NovelID:             novelID,
		Status:              model.RewriteStatusQueued,
		ReviewPolicy:        policy,
		BaseProjectRevision: d.Project.Revision,
		Presets:             storyctx.NormalizeRewritePresets(req.Presets),
		GlobalInstruction:   strings.TrimSpace(req.GlobalInstruction),
		PreserveConstraints: strings.TrimSpace(req.PreserveConstraints),
		TargetWords:         targetWords,
		UseNextAnchor:       req.UseNextAnchor,
		AutoSummary:         req.AutoSummary,
		Items:               items,
		CurrentIndex:        0,
	}
	saved, err := s.Store.SaveRewriteJob(job)
	if err != nil {
		mgr.bookLock.Release(novelID, jobID)
		_ = s.Store.DeleteRewriteJob(novelID, jobID)
		return model.RewriteJob{}, err
	}

	s.startRewriteWorker(novelID, saved.ID)
	return saved, nil
}

// ListRewriteJobs lists recent rewrite jobs for a novel (defaults to limit 10 if <= 0).
func (s *Service) ListRewriteJobs(novelID string, limit int) ([]model.RewriteJob, error) {
	if limit <= 0 {
		limit = 10
	}
	return s.Store.ListRewriteJobs(novelID, limit)
}

// GetRewriteJob returns a single persisted rewrite job.
func (s *Service) GetRewriteJob(novelID, jobID string) (model.RewriteJob, error) {
	return s.Store.GetRewriteJob(novelID, jobID)
}

// PauseRewriteJob pauses an active or queued job cleanly, preserving all generated candidates.
func (s *Service) PauseRewriteJob(novelID, jobID string) (model.RewriteJob, error) {
	job, err := s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	if job.IsTerminal() {
		return model.RewriteJob{}, errors.New("invalid: 作业已结束，无法暂停")
	}
	s.stopRewriteWorker(jobID, false)

	job, err = s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	if !job.IsTerminal() && job.Status != model.RewriteStatusReadyToApply {
		for i := range job.Items {
			if job.Items[i].Status == model.RewriteItemGenerating {
				job.Items[i].Status = model.RewriteItemPending
			}
		}
		job.Status = model.RewriteStatusPaused
		job, err = s.Store.SaveRewriteJob(job)
		if err != nil {
			return model.RewriteJob{}, err
		}
		s.emitRewriteEvent(jobID, "job_paused", map[string]any{
			"job_id": job.ID,
			"status": job.Status,
			"reason": "paused_by_user",
		})
	}
	return job, nil
}

// ResumeRewriteJob resumes a paused, paused_for_review, or paused_on_error job
// (including jobs self-healed after a process restart).
func (s *Service) ResumeRewriteJob(novelID, jobID string) (model.RewriteJob, error) {
	job, err := s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	if job.IsTerminal() {
		return model.RewriteJob{}, errors.New("invalid: 作业已结束，无法恢复")
	}
	if s.IsRewriteJobWorkerActive(jobID) {
		return job, nil
	}

	mgr := s.rewriteManager()
	if err := mgr.bookLock.Acquire(novelID, jobID, "rewrite_job"); err != nil {
		return model.RewriteJob{}, err
	}

	hasPending := false
	hasReady := false
	for i := range job.Items {
		switch job.Items[i].Status {
		case model.RewriteItemFailed, model.RewriteItemGenerating:
			job.Items[i].Status = model.RewriteItemPending
			job.Items[i].Error = ""
			hasPending = true
		case model.RewriteItemPending:
			hasPending = true
		case model.RewriteItemReadyForReview:
			hasReady = true
		}
	}

	job.Error = ""
	if !hasPending {
		if hasReady {
			job.Status = model.RewriteStatusReadyToApply
			job, err = s.Store.SaveRewriteJob(job)
			return job, err
		}
		job.Status = model.RewriteStatusCompleted
		mgr.bookLock.Release(novelID, jobID)
		job, err = s.Store.SaveRewriteJob(job)
		return job, err
	}

	job.Status = model.RewriteStatusQueued
	job, err = s.Store.SaveRewriteJob(job)
	if err != nil {
		return model.RewriteJob{}, err
	}
	s.startRewriteWorker(novelID, jobID)
	return job, nil
}

// CancelRewriteJob aborts any running worker, marks the job cancelled, and releases BookMutationLock.
func (s *Service) CancelRewriteJob(novelID, jobID string) (model.RewriteJob, error) {
	job, err := s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	if job.Status == model.RewriteStatusCompleted {
		return model.RewriteJob{}, errors.New("invalid: 已完成的作业无法取消")
	}
	s.stopRewriteWorker(jobID, true)

	job, err = s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	for i := range job.Items {
		if job.Items[i].Status == model.RewriteItemGenerating {
			job.Items[i].Status = model.RewriteItemPending
		}
	}
	job.Status = model.RewriteStatusCancelled
	job, err = s.Store.SaveRewriteJob(job)
	if err != nil {
		return model.RewriteJob{}, err
	}
	s.rewriteManager().bookLock.Release(novelID, jobID)
	s.emitRewriteEvent(jobID, "job_cancelled", map[string]any{
		"job_id": job.ID,
		"status": job.Status,
	})
	return job, nil
}

// DeleteRewriteJob cancels any running worker, releases BookMutationLock, and removes disk files.
func (s *Service) DeleteRewriteJob(novelID, jobID string) error {
	if _, err := s.Store.GetRewriteJob(novelID, jobID); err != nil {
		return err
	}
	s.stopRewriteWorker(jobID, true)
	s.rewriteManager().bookLock.Release(novelID, jobID)
	return s.Store.DeleteRewriteJob(novelID, jobID)
}

// RetryRewriteChapter re-queues one chapter in a batch job (optionally updating its per-chapter note)
// without mutating the batch-level static system prefix.
func (s *Service) RetryRewriteChapter(novelID, jobID, chapterID string, req RetryRewriteChapterRequest) (model.RewriteJob, error) {
	job, err := s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	if job.IsTerminal() {
		return model.RewriteJob{}, errors.New("invalid: 作业已结束，无法重试章节")
	}

	s.stopRewriteWorker(jobID, false)

	job, err = s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteJob{}, err
	}
	idx := -1
	for i := range job.Items {
		if job.Items[i].ChapterID == chapterID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return model.RewriteJob{}, store.ErrNotFound
	}
	if job.Items[idx].Status == model.RewriteItemApplied {
		return model.RewriteJob{}, store.ErrConflict
	}

	if err := s.rewriteManager().bookLock.Acquire(novelID, jobID, "rewrite_job"); err != nil {
		return model.RewriteJob{}, err
	}

	if req.ChapterNote != nil {
		job.Items[idx].ChapterNote = strings.TrimSpace(*req.ChapterNote)
	}
	if norm := storyctx.NormalizeRewritePresets(req.Presets); len(norm) > 0 {
		extra := "本章额外重点维度：" + strings.Join(norm, "、")
		if job.Items[idx].ChapterNote != "" {
			job.Items[idx].ChapterNote += "\n" + extra
		} else {
			job.Items[idx].ChapterNote = extra
		}
	}
	job.Items[idx].Status = model.RewriteItemPending
	job.Items[idx].Error = ""
	job.Items[idx].CandidateWords = 0
	job.Items[idx].CandidateSummary = ""
	job.CurrentIndex = idx
	job.Status = model.RewriteStatusQueued
	job.Error = ""

	saved, err := s.Store.SaveRewriteJob(job)
	if err != nil {
		return model.RewriteJob{}, err
	}
	s.startRewriteWorker(novelID, jobID)
	return saved, nil
}

// GetRewriteChapterDiff returns baseline, current disk manuscript, candidate rewrite,
// conflict status, and precomputed paragraph diff blocks for one chapter.
func (s *Service) GetRewriteChapterDiff(novelID, jobID, chapterID string) (model.RewriteChapterDiff, error) {
	job, err := s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return model.RewriteChapterDiff{}, err
	}
	var item *model.RewriteChapterItem
	for i := range job.Items {
		if job.Items[i].ChapterID == chapterID {
			item = &job.Items[i]
			break
		}
	}
	if item == nil {
		return model.RewriteChapterDiff{}, store.ErrNotFound
	}
	curCh, err := s.Store.GetChapter(novelID, chapterID)
	if err != nil {
		return model.RewriteChapterDiff{}, err
	}
	baseBody, err := s.Store.GetRewriteBaseline(novelID, jobID, chapterID)
	if err != nil {
		baseBody = curCh.ContentMD
	}
	candBody, err := s.Store.GetRewriteCandidate(novelID, jobID, chapterID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return model.RewriteChapterDiff{}, err
	}
	hasConflict := curCh.Revision != item.BaseRevision || curCh.BodyHash != item.BaseBodyHash
	return model.RewriteChapterDiff{
		ChapterID:        item.ChapterID,
		ChapterNo:        item.ChapterNo,
		Title:            item.Title,
		BaseRevision:     item.BaseRevision,
		CurrentRevision:  curCh.Revision,
		BaseBodyHash:     item.BaseBodyHash,
		CurrentBodyHash:  curCh.BodyHash,
		HasConflict:      hasConflict,
		Base:             baseBody,
		Current:          curCh.ContentMD,
		Candidate:        candBody,
		CandidateSummary: item.CandidateSummary,
		Blocks:           ComputeParagraphDiff(baseBody, candBody),
	}, nil
}

// ApplyRewriteJob atomically commits selected rewritten chapters via a single CommitReviewed
// transaction (1 Project.Revision increment, 1 undo log). If any target chapter changed on disk
// (Revision or BodyHash mismatch) and no force_resolve directive was supplied, it refuses to
// overwrite and returns *RewriteConflictError with full 3-way comparison payloads.
func (s *Service) ApplyRewriteJob(novelID, jobID string, req ApplyRewriteJobRequest) (ApplyRewriteJobResult, error) {
	job, err := s.Store.GetRewriteJob(novelID, jobID)
	if err != nil {
		return ApplyRewriteJobResult{}, err
	}
	if job.IsTerminal() {
		return ApplyRewriteJobResult{}, errors.New("invalid: 作业已结束，无法重复应用")
	}
	if s.IsRewriteJobWorkerActive(jobID) {
		return ApplyRewriteJobResult{}, store.ErrConflict
	}

	itemIndexByID := make(map[string]int, len(job.Items))
	for i, it := range job.Items {
		itemIndexByID[it.ChapterID] = i
	}

	var targetIndices []int
	if len(req.ChapterIDs) == 0 {
		for i, it := range job.Items {
			if it.Status == model.RewriteItemReadyForReview {
				targetIndices = append(targetIndices, i)
			}
		}
	} else {
		seen := make(map[string]bool, len(req.ChapterIDs))
		for _, chID := range req.ChapterIDs {
			idx, ok := itemIndexByID[chID]
			if !ok {
				return ApplyRewriteJobResult{}, store.ErrNotFound
			}
			if seen[chID] {
				continue
			}
			seen[chID] = true
			if job.Items[idx].Status != model.RewriteItemReadyForReview {
				return ApplyRewriteJobResult{}, fmt.Errorf("invalid: 第%d章当前状态(%s)不可应用", job.Items[idx].ChapterNo, job.Items[idx].Status)
			}
			targetIndices = append(targetIndices, idx)
		}
	}
	if len(targetIndices) == 0 {
		return ApplyRewriteJobResult{}, errors.New("invalid: 没有可应用的待审阅章节")
	}

	d, err := s.Store.GetNovel(novelID)
	if err != nil {
		return ApplyRewriteJobResult{}, err
	}
	_, _, refs, err := s.novelSources(d.Project)
	if err != nil {
		return ApplyRewriteJobResult{}, err
	}
	curByID := make(map[string]model.NovelChapter, len(d.Chapters))
	for _, ch := range d.Chapters {
		curByID[ch.ID] = ch
	}

	var conflicts []model.RewriteConflictChapter
	var changes []model.NovelChapter
	var appliedIndices []int
	var discardedIndices []int
	var appliedChapterIDs []string

	for _, idx := range targetIndices {
		it := job.Items[idx]
		candBody, err := s.Store.GetRewriteCandidate(novelID, jobID, it.ChapterID)
		if err != nil {
			return ApplyRewriteJobResult{}, fmt.Errorf("missing candidate for chapter %s: %w", it.ChapterID, err)
		}
		baseBody, _ := s.Store.GetRewriteBaseline(novelID, jobID, it.ChapterID)

		curCh, exists := curByID[it.ChapterID]
		conflicted := !exists || curCh.Revision != it.BaseRevision || curCh.BodyHash != it.BaseBodyHash
		if conflicted {
			choice := strings.ToLower(strings.TrimSpace(req.ForceResolve[it.ChapterID]))
			switch choice {
			case "keep_current":
				discardedIndices = append(discardedIndices, idx)
				continue
			case "candidate":
				if !exists {
					return ApplyRewriteJobResult{}, store.ErrNotFound
				}
				// Author explicitly confirmed overwriting current manuscript with candidate.
			default:
				reason := "章节在重写期间已被手动修改（Revision/BodyHash 发生变化）"
				if !exists {
					reason = "章节在重写期间已被删除"
				}
				conflicts = append(conflicts, model.RewriteConflictChapter{
					ChapterID:       it.ChapterID,
					ChapterNo:       it.ChapterNo,
					Title:           it.Title,
					BaseRevision:    it.BaseRevision,
					CurrentRevision: curCh.Revision,
					BaseBodyHash:    it.BaseBodyHash,
					CurrentBodyHash: curCh.BodyHash,
					Base:            baseBody,
					Current:         curCh.ContentMD,
					Candidate:       candBody,
					Reason:          reason,
				})
				continue
			}
		}

		nextCh := curCh
		nextCh.ContentMD = candBody
		nextCh.Status = "revised"
		if sum := strings.TrimSpace(it.CandidateSummary); sum != "" {
			nextCh.Summary = sum
			nextCh.SummaryStale = false
		} else {
			nextCh.SummaryStale = true
		}
		changes = append(changes, nextCh)
		appliedIndices = append(appliedIndices, idx)
		appliedChapterIDs = append(appliedChapterIDs, it.ChapterID)
	}

	if len(conflicts) > 0 {
		return ApplyRewriteJobResult{}, &RewriteConflictError{
			NovelID:   novelID,
			JobID:     jobID,
			Conflicts: conflicts,
			Message:   fmt.Sprintf("检测到 %d 个章节在重写期间被修改，请通过三方比对解决冲突后再应用", len(conflicts)),
		}
	}

	savedProj := d.Project
	var savedChapters []model.NovelChapter
	if len(changes) > 0 {
		savedProj, savedChapters, err = s.Store.CommitReviewed(d.Project, changes, nil, refs)
		if err != nil {
			return ApplyRewriteJobResult{}, err
		}
	}

	for _, idx := range appliedIndices {
		job.Items[idx].Status = model.RewriteItemApplied
	}
	for _, idx := range discardedIndices {
		job.Items[idx].Status = model.RewriteItemDiscarded
	}

	hasPending := false
	hasReady := false
	for _, it := range job.Items {
		switch it.Status {
		case model.RewriteItemPending, model.RewriteItemFailed, model.RewriteItemGenerating:
			hasPending = true
		case model.RewriteItemReadyForReview:
			hasReady = true
		}
	}

	wakeNext := false
	if !hasPending && !hasReady {
		job.Status = model.RewriteStatusCompleted
		s.rewriteManager().bookLock.Release(novelID, jobID)
	} else if job.IsStepByStep() && hasPending && !hasReady {
		job.Status = model.RewriteStatusQueued
		wakeNext = true
	} else if hasReady {
		job.Status = model.RewriteStatusReadyToApply
	} else {
		job.Status = model.RewriteStatusPausedForReview
	}

	savedJob, err := s.Store.SaveRewriteJob(job)
	if err != nil {
		return ApplyRewriteJobResult{}, err
	}
	if savedJob.Status == model.RewriteStatusCompleted {
		s.emitRewriteEvent(jobID, "job_done", map[string]any{
			"job_id": savedJob.ID,
			"status": savedJob.Status,
		})
	} else if wakeNext {
		s.startRewriteWorker(novelID, jobID)
	}

	return ApplyRewriteJobResult{
		Job:                savedJob,
		Project:            savedProj,
		Chapters:           savedChapters,
		AffectedRPSessions: s.affectedRPSessions(novelID, appliedChapterIDs),
	}, nil
}

func (s *Service) startRewriteWorker(novelID, jobID string) {
	mgr := s.rewriteManager()
	mgr.mu.Lock()
	if _, exists := mgr.runs[jobID]; exists {
		mgr.mu.Unlock()
		return
	}
	runCtx, cancel := context.WithCancel(context.Background())
	run := &rewriteRun{
		cancel: cancel,
		done:   make(chan struct{}),
	}
	mgr.runs[jobID] = run
	mgr.mu.Unlock()

	go s.runRewriteWorker(novelID, jobID, runCtx, run)
}

func (s *Service) stopRewriteWorker(jobID string, isCancel bool) {
	mgr := s.rewriteManager()
	mgr.mu.Lock()
	run := mgr.runs[jobID]
	mgr.mu.Unlock()
	if run == nil {
		return
	}
	if isCancel {
		run.requestCancel()
	} else {
		run.requestPause()
	}
	<-run.done
}

func (s *Service) runRewriteWorker(novelID, jobID string, runCtx context.Context, run *rewriteRun) {
	mgr := s.rewriteManager()
	detachRun := func() {
		mgr.mu.Lock()
		if mgr.runs[jobID] == run {
			delete(mgr.runs, jobID)
		}
		mgr.mu.Unlock()
	}
	defer func() {
		detachRun()
		close(run.done)
	}()

	// Respect global background LLM worker concurrency cap (<= 2).
	select {
	case mgr.workerSem <- struct{}{}:
		defer func() { <-mgr.workerSem }()
	case <-runCtx.Done():
		return
	}

	for {
		if run.isCanceled() || run.isPaused() {
			return
		}
		job, err := s.Store.GetRewriteJob(novelID, jobID)
		if err != nil || job.IsTerminal() {
			return
		}

		nextIdx := -1
		hasReady := false
		for i, it := range job.Items {
			if it.Status == model.RewriteItemPending && nextIdx < 0 {
				nextIdx = i
			}
			if it.Status == model.RewriteItemReadyForReview {
				hasReady = true
			}
		}
		if nextIdx < 0 {
			if hasReady {
				job.Status = model.RewriteStatusReadyToApply
			} else {
				job.Status = model.RewriteStatusCompleted
				mgr.bookLock.Release(novelID, jobID)
			}
			saved, saveErr := s.Store.SaveRewriteJob(job)
			detachRun()
			if saveErr == nil {
				s.emitRewriteEvent(jobID, "job_done", map[string]any{
					"job_id": saved.ID,
					"status": saved.Status,
				})
			}
			return
		}

		job.Status = model.RewriteStatusRunning
		job.CurrentIndex = nextIdx
		job.Error = ""
		job.Items[nextIdx].Status = model.RewriteItemGenerating
		job.Items[nextIdx].Attempts++
		job.Items[nextIdx].Error = ""
		job, err = s.Store.SaveRewriteJob(job)
		if err != nil {
			return
		}

		it := job.Items[nextIdx]
		s.emitRewriteEvent(jobID, "chapter_start", map[string]any{
			"job_id":     job.ID,
			"chapter_id": it.ChapterID,
			"chapter_no": it.ChapterNo,
			"title":      it.Title,
			"index":      nextIdx,
			"total":      len(job.Items),
		})

		candBody, candSummary, rewriteErr := s.rewriteBatchChapter(runCtx, job, nextIdx)
		if rewriteErr != nil {
			if run.isCanceled() || run.isPaused() {
				// Leave final status persistence to PauseRewriteJob / CancelRewriteJob.
				return
			}
			job, err = s.Store.GetRewriteJob(novelID, jobID)
			if err != nil || job.IsTerminal() {
				return
			}
			job.Items[nextIdx].Status = model.RewriteItemFailed
			job.Items[nextIdx].Error = rewriteErr.Error()
			job.Status = model.RewriteStatusPausedOnError
			job.Error = rewriteErr.Error()
			_, _ = s.Store.SaveRewriteJob(job)
			detachRun()
			s.emitRewriteEvent(jobID, "chapter_error", map[string]any{
				"job_id":     job.ID,
				"chapter_id": it.ChapterID,
				"chapter_no": it.ChapterNo,
				"error":      rewriteErr.Error(),
			})
			s.emitRewriteEvent(jobID, "job_paused", map[string]any{
				"job_id": job.ID,
				"status": job.Status,
				"error":  job.Error,
			})
			return
		}

		if run.isCanceled() {
			return
		}

		if err := s.Store.SaveRewriteCandidate(novelID, jobID, it.ChapterID, candBody); err != nil {
			job.Items[nextIdx].Status = model.RewriteItemFailed
			job.Items[nextIdx].Error = err.Error()
			job.Status = model.RewriteStatusPausedOnError
			job.Error = err.Error()
			_, _ = s.Store.SaveRewriteJob(job)
			detachRun()
			s.emitRewriteEvent(jobID, "job_paused", map[string]any{
				"job_id": job.ID,
				"status": job.Status,
				"error":  job.Error,
			})
			return
		}

		job.Items[nextIdx].Status = model.RewriteItemReadyForReview
		job.Items[nextIdx].CandidateWords = utf8.RuneCountInString(candBody)
		job.Items[nextIdx].CandidateSummary = candSummary
		job.Items[nextIdx].Error = ""

		morePending := false
		for i := range job.Items {
			if job.Items[i].Status == model.RewriteItemPending {
				morePending = true
				break
			}
		}

		switch {
		case run.isPaused():
			job.Status = model.RewriteStatusPaused
		case job.IsStepByStep():
			job.Status = model.RewriteStatusPausedForReview
		case !morePending:
			job.Status = model.RewriteStatusReadyToApply
		default:
			job.Status = model.RewriteStatusRunning
		}

		job, err = s.Store.SaveRewriteJob(job)
		if err != nil {
			return
		}

		if job.Status != model.RewriteStatusRunning {
			detachRun()
		}

		s.emitRewriteEvent(jobID, "chapter_ready", map[string]any{
			"job_id":            job.ID,
			"chapter_id":        it.ChapterID,
			"chapter_no":        it.ChapterNo,
			"title":             it.Title,
			"index":             nextIdx,
			"total":             len(job.Items),
			"candidate_words":   job.Items[nextIdx].CandidateWords,
			"candidate_summary": job.Items[nextIdx].CandidateSummary,
		})

		switch job.Status {
		case model.RewriteStatusPaused, model.RewriteStatusPausedForReview:
			s.emitRewriteEvent(jobID, "job_paused", map[string]any{
				"job_id":     job.ID,
				"status":     job.Status,
				"chapter_id": it.ChapterID,
			})
			return
		case model.RewriteStatusReadyToApply:
			s.emitRewriteEvent(jobID, "job_done", map[string]any{
				"job_id": job.ID,
				"status": job.Status,
			})
			return
		}
	}
}

// appendBatchRewriteSystemRules appends batch-wide rewrite directives to the static
// system prefix so all chapters in the same batch share byte-identical system prompts
// (protecting LLM Prefix Cache across serial relay and restarts).
func appendBatchRewriteSystemRules(baseSys string, job model.RewriteJob) string {
	presets := storyctx.FormatRewritePresets(job.Presets)
	globalInst := strings.TrimSpace(job.GlobalInstruction)
	constraints := strings.TrimSpace(job.PreserveConstraints)
	if presets == "" && globalInst == "" && constraints == "" {
		return baseSys
	}
	var b strings.Builder
	b.WriteString(baseSys)
	b.WriteString("\n[本批次重写总要求]\n")
	if presets != "" {
		b.WriteString("重写维度预设：\n")
		b.WriteString(presets)
		b.WriteString("\n")
	}
	if globalInst != "" {
		b.WriteString("批量重写总指令：\n")
		b.WriteString(globalInst)
		b.WriteString("\n")
	}
	if constraints != "" {
		b.WriteString("硬性保留约束（必须严格遵守，不得遗漏或篡改）：\n")
		b.WriteString(constraints)
		b.WriteString("\n")
	}
	return b.String()
}

func (s *Service) rewriteBatchChapter(ctx context.Context, job model.RewriteJob, itemIdx int) (string, string, error) {
	d, err := s.Store.GetNovel(job.NovelID)
	if err != nil {
		return "", "", err
	}
	world, chars, _, err := s.novelSources(d.Project)
	if err != nil {
		return "", "", err
	}

	it := job.Items[itemIdx]
	novelIdx := -1
	for i, ch := range d.Chapters {
		if ch.ID == it.ChapterID {
			novelIdx = i
			break
		}
	}
	if novelIdx < 0 {
		return "", "", store.ErrNotFound
	}
	ch := d.Chapters[novelIdx]

	// Use the snapshotted baseline body when available so generation matches BaseBodyHash.
	if baseBody, err := s.Store.GetRewriteBaseline(job.NovelID, job.ID, ch.ID); err == nil && strings.TrimSpace(baseBody) != "" {
		ch.ContentMD = baseBody
	}

	itemByChID := make(map[string]model.RewriteChapterItem, len(job.Items))
	for _, item := range job.Items {
		itemByChID[item.ChapterID] = item
	}

	// Build rolling previous-chapter summaries window (preferring freshly rewritten summaries).
	var prevSummaries []string
	for i := 0; i < novelIdx; i++ {
		prevCh := d.Chapters[i]
		if prevItem, ok := itemByChID[prevCh.ID]; ok &&
			(prevItem.Status == model.RewriteItemReadyForReview || prevItem.Status == model.RewriteItemApplied) {
			if sum := strings.TrimSpace(prevItem.CandidateSummary); sum != "" {
				prevSummaries = append(prevSummaries, fmt.Sprintf("第%d章 %s", prevCh.ChapterNo, sum))
				continue
			}
			if cand, err := s.Store.GetRewriteCandidate(job.NovelID, job.ID, prevCh.ID); err == nil && strings.TrimSpace(cand) != "" {
				prevSummaries = append(prevSummaries, fmt.Sprintf("第%d章 %s", prevCh.ChapterNo, headRunes(cand, 160)))
				continue
			}
		}
		if !prevCh.SummaryStale && strings.TrimSpace(prevCh.Summary) != "" {
			prevSummaries = append(prevSummaries, fmt.Sprintf("第%d章 %s", prevCh.ChapterNo, prevCh.Summary))
		}
	}
	if len(prevSummaries) > 12 {
		prevSummaries = prevSummaries[len(prevSummaries)-12:]
	}

	// Serial relay: previous chapter's tail comes from its newly rewritten candidate when available.
	var prevTail string
	if novelIdx > 0 {
		prevCh := d.Chapters[novelIdx-1]
		if prevItem, ok := itemByChID[prevCh.ID]; ok &&
			(prevItem.Status == model.RewriteItemReadyForReview || prevItem.Status == model.RewriteItemApplied) {
			if cand, err := s.Store.GetRewriteCandidate(job.NovelID, job.ID, prevCh.ID); err == nil && strings.TrimSpace(cand) != "" {
				prevTail = tailRunes(cand, 600)
			}
		}
		if prevTail == "" {
			prevTail = tailRunes(prevCh.ContentMD, 600)
		}
	}

	var nextHead string
	if job.UseNextAnchor && novelIdx+1 < len(d.Chapters) {
		nextHead = headRunes(d.Chapters[novelIdx+1].ContentMD, 400)
	}

	// Retrieve RAG memories once per chapter, strictly excluding the current chapter's self-recall.
	var ragMems []string
	if !d.Project.RAGDisabled && len(d.Project.RAGBindings) > 0 {
		qInst := strings.TrimSpace(it.ChapterNote)
		if qInst == "" {
			qInst = strings.TrimSpace(job.GlobalInstruction)
		}
		if qInst == "" {
			qInst = strings.TrimSpace(job.PreserveConstraints)
		}
		qExcerpt := ""
		if strings.TrimSpace(ch.BeatSheet) == "" {
			qExcerpt = headRunes(ch.ContentMD, 160)
		}
		q := BuildNovelQuery(ch, qInst, qExcerpt)
		exclude := []string{"chapters/" + ch.ID + ".md"}
		var loreTexts []string
		if world != nil {
			scanText := ch.Title + "\n" + ch.BeatSheet + "\n" + ch.ContentMD + "\n" + job.GlobalInstruction + "\n" + job.PreserveConstraints + "\n" + it.ChapterNote
			for _, e := range storyctx.MatchLorebook(world.Lorebook, scanText, 2048) {
				loreTexts = append(loreTexts, e.Name+" "+e.Content)
			}
		}
		mems, meta := s.retrieveNovel(ctx, d.Project, q, loreTexts, exclude, 1800, 4*time.Second)
		ragMems = mems
		s.emitRewriteEvent(job.ID, "rag_meta", map[string]any{
			"job_id":     job.ID,
			"chapter_id": ch.ID,
			"meta":       meta,
		})
	}

	deltaFn := func(chunk string) error {
		s.emitRewriteEvent(job.ID, "delta", map[string]any{
			"job_id":     job.ID,
			"chapter_id": ch.ID,
			"text":       chunk,
		})
		return nil
	}

	var candidateBody string
	totalRunes := utf8.RuneCountInString(ch.ContentMD)
	if totalRunes > longChapterThresholdRunes {
		segments := splitLongChapterSegments(ch.ContentMD, longChapterSegmentMinRunes, longChapterSegmentMaxRunes)
		rewrittenSegs := make([]string, 0, len(segments))
		for segIdx, seg := range segments {
			segPrevTail := prevTail
			if segIdx > 0 {
				segPrevTail = tailRunes(rewrittenSegs[segIdx-1], 400)
			}
			segNextHead := nextHead
			segUseNext := job.UseNextAnchor && nextHead != ""
			if segIdx+1 < len(segments) {
				segNextHead = headRunes(segments[segIdx+1], 200)
				segUseNext = true
			}
			segNote := fmt.Sprintf("超长章分段重写（第 %d/%d 段）：仅重写本段正文并自然衔接前后段，不要复写其他段落。", segIdx+1, len(segments))
			if strings.TrimSpace(it.ChapterNote) != "" {
				segNote = it.ChapterNote + "\n" + segNote
			}
			segCh := ch
			segCh.ContentMD = seg
			segTarget := 0
			if job.TargetWords > 0 {
				segTarget = max(600, job.TargetWords/len(segments))
			}
			msgs := storyctx.AssembleNovelChapterRewrite(d.Project, world, chars, segCh, storyctx.ChapterRewriteOptions{
				PrevSummaries: prevSummaries,
				PrevTail:      segPrevTail,
				NextHead:      segNextHead,
				UseNextAnchor: segUseNext,
				Instruction:   segNote,
				TargetWords:   segTarget,
			})
			msgs[0].Content = appendBatchRewriteSystemRules(msgs[0].Content, job)
			if len(ragMems) > 0 {
				msgs = storyctx.InjectRAGMemoriesIntoMessages(msgs, ragMems)
			}
			budget := max(utf8.RuneCountInString(seg), 2000)
			if segTarget > 0 {
				budget = segTarget
			}
			out, err := s.complete(ctx, msgs, min(budget, 4500), deltaFn)
			if err != nil {
				return "", "", err
			}
			rewrittenSegs = append(rewrittenSegs, strings.TrimSpace(out))
		}
		candidateBody = strings.Join(rewrittenSegs, "\n\n")
	} else {
		msgs := storyctx.AssembleNovelChapterRewrite(d.Project, world, chars, ch, storyctx.ChapterRewriteOptions{
			PrevSummaries: prevSummaries,
			PrevTail:      prevTail,
			NextHead:      nextHead,
			UseNextAnchor: job.UseNextAnchor,
			Instruction:   it.ChapterNote,
			TargetWords:   job.TargetWords,
		})
		msgs[0].Content = appendBatchRewriteSystemRules(msgs[0].Content, job)
		if len(ragMems) > 0 {
			msgs = storyctx.InjectRAGMemoriesIntoMessages(msgs, ragMems)
		}
		budget := job.TargetWords
		if budget <= 0 {
			budget = min(max(totalRunes, 2000), 6000)
		}
		out, err := s.complete(ctx, msgs, budget, deltaFn)
		if err != nil {
			return "", "", err
		}
		candidateBody = out
	}

	var candidateSummary string
	if job.AutoSummary {
		sum, err := s.complete(ctx, messages("仅输出200字以内的本章剧情摘要，保留人物、关键事件与伏笔", candidateBody), 250, nil)
		if err == nil {
			candidateSummary = strings.TrimSpace(sum)
		}
	}
	return candidateBody, candidateSummary, nil
}

// splitLongChapterSegments splits an over-length chapter (> 6000 runes) along paragraph
// or scene breaks into 2500..3500-rune segments so single LLM calls never hit length truncation.
func splitLongChapterSegments(content string, targetMin, targetMax int) []string {
	normalized := strings.ReplaceAll(strings.TrimSpace(content), "\r\n", "\n")
	if normalized == "" {
		return nil
	}
	rawParas := strings.Split(normalized, "\n\n")
	var units []string
	for _, p := range rawParas {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if utf8.RuneCountInString(p) <= targetMax {
			units = append(units, p)
			continue
		}
		// Split oversized single paragraph by single newlines or rune chunks.
		lines := strings.Split(p, "\n")
		for _, line := range lines {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			r := []rune(line)
			for len(r) > targetMax {
				cut := targetMax
				for i := targetMax - 1; i >= targetMin && i < len(r); i-- {
					switch r[i] {
					case '。', '！', '？', '!', '?', '；':
						cut = i + 1
						goto foundCut
					}
				}
			foundCut:
				units = append(units, strings.TrimSpace(string(r[:cut])))
				r = r[cut:]
			}
			if len(r) > 0 {
				units = append(units, strings.TrimSpace(string(r)))
			}
		}
	}

	var segments []string
	var cur []string
	curRunes := 0
	for _, u := range units {
		uRunes := utf8.RuneCountInString(u)
		if curRunes > 0 && curRunes+uRunes > targetMax && curRunes >= targetMin/2 {
			segments = append(segments, strings.Join(cur, "\n\n"))
			cur = nil
			curRunes = 0
		}
		cur = append(cur, u)
		curRunes += uRunes
	}
	if len(cur) > 0 {
		segments = append(segments, strings.Join(cur, "\n\n"))
	}
	return segments
}

// ComputeParagraphDiff computes paragraph-level diff blocks between base and candidate text.
func ComputeParagraphDiff(base, candidate string) []model.DiffBlock {
	splitParas := func(s string) []string {
		s = strings.TrimSpace(strings.ReplaceAll(s, "\r\n", "\n"))
		if s == "" {
			return nil
		}
		raw := strings.Split(s, "\n\n")
		out := make([]string, 0, len(raw))
		for _, p := range raw {
			if t := strings.TrimSpace(p); t != "" {
				out = append(out, t)
			}
		}
		return out
	}
	a := splitParas(base)
	b := splitParas(candidate)
	if len(a) == 0 && len(b) == 0 {
		return []model.DiffBlock{}
	}
	if len(a) == 0 {
		return []model.DiffBlock{{Kind: "insert", Candidate: strings.Join(b, "\n\n")}}
	}
	if len(b) == 0 {
		return []model.DiffBlock{{Kind: "delete", Base: strings.Join(a, "\n\n")}}
	}
	// Guard memory on huge chapters (> 400 paragraphs).
	if len(a)*len(b) > 160000 {
		if base == candidate {
			return []model.DiffBlock{{Kind: "equal", Base: base, Candidate: candidate}}
		}
		return []model.DiffBlock{{Kind: "replace", Base: base, Candidate: candidate}}
	}

	m, n := len(a), len(b)
	dp := make([][]int, m+1)
	for i := range dp {
		dp[i] = make([]int, n+1)
	}
	for i := m - 1; i >= 0; i-- {
		for j := n - 1; j >= 0; j-- {
			if a[i] == b[j] {
				dp[i][j] = dp[i+1][j+1] + 1
			} else if dp[i+1][j] >= dp[i][j+1] {
				dp[i][j] = dp[i+1][j]
			} else {
				dp[i][j] = dp[i][j+1]
			}
		}
	}

	var blocks []model.DiffBlock
	var delBuf, insBuf []string
	flushPending := func() {
		switch {
		case len(delBuf) > 0 && len(insBuf) > 0:
			blocks = append(blocks, model.DiffBlock{
				Kind:      "replace",
				Base:      strings.Join(delBuf, "\n\n"),
				Candidate: strings.Join(insBuf, "\n\n"),
			})
		case len(delBuf) > 0:
			blocks = append(blocks, model.DiffBlock{
				Kind: "delete",
				Base: strings.Join(delBuf, "\n\n"),
			})
		case len(insBuf) > 0:
			blocks = append(blocks, model.DiffBlock{
				Kind:      "insert",
				Candidate: strings.Join(insBuf, "\n\n"),
			})
		}
		delBuf, insBuf = nil, nil
	}

	i, j := 0, 0
	for i < m && j < n {
		if a[i] == b[j] {
			flushPending()
			blocks = append(blocks, model.DiffBlock{
				Kind:      "equal",
				Base:      a[i],
				Candidate: b[j],
			})
			i++
			j++
		} else if dp[i+1][j] >= dp[i][j+1] {
			delBuf = append(delBuf, a[i])
			i++
		} else {
			insBuf = append(insBuf, b[j])
			j++
		}
	}
	for ; i < m; i++ {
		delBuf = append(delBuf, a[i])
	}
	for ; j < n; j++ {
		insBuf = append(insBuf, b[j])
	}
	flushPending()
	return blocks
}
