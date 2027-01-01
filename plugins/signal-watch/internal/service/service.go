package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lwt/shared/lwtkit"

	"lwt/plugins/signal-watch/internal/adapter"
	"lwt/plugins/signal-watch/internal/archive"
	"lwt/plugins/signal-watch/internal/dedup"
	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/notify"
	"lwt/plugins/signal-watch/internal/trend"
)

const (
	MaxWorkers      = 6
	MaxItemsPerRun  = 500
	DiskStatsTTL    = 30 * time.Second
)

type SignalService struct {
	stateDir  string
	startedAt time.Time
	arch      *archive.Manager
	store     *archive.Store
	registry  *adapter.Registry
	notifier  *notify.Client
	sse       *lwtkit.SSEHub

	mu         sync.RWMutex
	sources    map[string]model.SourceConfig
	sourceFSMs map[string]*lwtkit.TargetStateMachine
	sourceLast map[string]time.Time
	topics     map[string]model.TopicConfig
	topicFSMs  map[string]*trend.TopicBurstFSM
	runs       map[string]*model.RunRecord
	reqIndex   map[string]string // requestId -> runId idempotency
	lastFetch  time.Time

	// Concurrency guards
	sem          chan struct{}
	inFlightMu   sync.Mutex
	inFlightKeys map[string]string // sourceID/"all" -> active runId (SingleFlight)
	reindexLock  atomic.Bool

	// Async disk usage cache (30s TTL)
	diskMu        sync.RWMutex
	diskBytes     int64
	diskFiles     int64
	diskScannedAt time.Time
	diskScanning  bool

	// Background lifecycle
	bgCancel context.CancelFunc
	bgWg     sync.WaitGroup
}

func New(stateDir string) (*SignalService, error) {
	arch, err := archive.NewManager(stateDir)
	if err != nil {
		return nil, err
	}
	store, err := archive.OpenStore(stateDir)
	if err != nil {
		return nil, err
	}

	svc := &SignalService{
		stateDir:     arch.StateDir(),
		startedAt:    time.Now().UTC(),
		arch:         arch,
		store:        store,
		registry:     adapter.NewRegistry(),
		notifier:     notify.NewClient(),
		sse:          lwtkit.NewSSEHub(),
		sources:      make(map[string]model.SourceConfig),
		sourceFSMs:   make(map[string]*lwtkit.TargetStateMachine),
		sourceLast:   make(map[string]time.Time),
		topics:       make(map[string]model.TopicConfig),
		topicFSMs:    make(map[string]*trend.TopicBurstFSM),
		runs:         make(map[string]*model.RunRecord),
		reqIndex:     make(map[string]string),
		sem:          make(chan struct{}, MaxWorkers),
		inFlightKeys: make(map[string]string),
	}

	if err := svc.loadConfigsAndJobs(); err != nil {
		_ = store.Close()
		return nil, err
	}

	// Crash recovery on startup: repair truncated half-lines and catch up SQLite index.
	if _, items, rerr := arch.RecoverRecentTails(2); rerr == nil && len(items) > 0 {
		_ = store.UpsertItemsAndCheckpoint(context.Background(), items, nil)
	}

	svc.triggerAsyncDiskScan()
	return svc, nil
}

func (s *SignalService) StartBackground() {
	ctx, cancel := context.WithCancel(context.Background())
	s.bgCancel = cancel
	s.bgWg.Add(1)
	go func() {
		defer s.bgWg.Done()
		schedTick := time.NewTicker(1 * time.Minute)
		walTick := time.NewTicker(30 * time.Minute)
		defer schedTick.Stop()
		defer walTick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-schedTick.C:
				s.runScheduledChecks()
			case <-walTick.C:
				_ = s.store.CheckpointWAL()
			}
		}
	}()
}

func (s *SignalService) Close() error {
	if s.bgCancel != nil {
		s.bgCancel()
		s.bgWg.Wait()
	}
	return s.store.Close()
}

func (s *SignalService) SSEHub() *lwtkit.SSEHub { return s.sse }
func (s *SignalService) Archive() *archive.Manager { return s.arch }
func (s *SignalService) Store() *archive.Store { return s.store }
func (s *SignalService) Notifier() *notify.Client { return s.notifier }

func (s *SignalService) sourcesPath() string { return filepath.Join(s.stateDir, "config", "sources.json") }
func (s *SignalService) topicsPath() string  { return filepath.Join(s.stateDir, "config", "topics.json") }
func (s *SignalService) jobsPath() string    { return filepath.Join(s.stateDir, "state", "jobs.json") }

func (s *SignalService) loadConfigsAndJobs() error {
	var srcList []model.SourceConfig
	if err := lwtkit.LoadJSON(s.sourcesPath(), &srcList); err != nil {
		return err
	}
	for _, src := range srcList {
		src.NormalizeDefaults()
		s.sources[src.ID] = src
		s.sourceFSMs[src.ID] = lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())
	}

	var topicList []model.TopicConfig
	if err := lwtkit.LoadJSON(s.topicsPath(), &topicList); err != nil {
		return err
	}
	for _, t := range topicList {
		t.NormalizeDefaults()
		s.topics[t.ID] = t
		s.topicFSMs[t.ID] = trend.NewTopicBurstFSM(t)
	}

	// Restore persisted jobs; mark any unfinished job from a previous process as "interrupted" (R7).
	var jobList []model.RunRecord
	if err := lwtkit.LoadJSON(s.jobsPath(), &jobList); err == nil {
		dirty := false
		for i := range jobList {
			r := jobList[i]
			if r.State == "queued" || r.State == "running" {
				r.State = "interrupted"
				r.Message = "interrupted by service restart"
				r.FinishedAt = time.Now().UTC()
				dirty = true
			}
			cp := r
			s.runs[cp.RunID] = &cp
			if cp.RequestID != "" {
				s.reqIndex[cp.RequestID] = cp.RunID
			}
		}
		if dirty {
			s.saveJobsLocked()
		}
	}
	return nil
}

func (s *SignalService) saveSourcesLocked() error {
	list := make([]model.SourceConfig, 0, len(s.sources))
	for _, src := range s.sources {
		list = append(list, src)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	return lwtkit.AtomicSaveJSON(s.sourcesPath(), list)
}

func (s *SignalService) saveTopicsLocked() error {
	list := make([]model.TopicConfig, 0, len(s.topics))
	for _, t := range s.topics {
		list = append(list, t)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	return lwtkit.AtomicSaveJSON(s.topicsPath(), list)
}

func (s *SignalService) saveJobsLocked() {
	list := make([]model.RunRecord, 0, len(s.runs))
	for _, r := range s.runs {
		list = append(list, *r)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].StartedAt.After(list[j].StartedAt) })
	if len(list) > 200 {
		list = list[:200]
	}
	_ = lwtkit.AtomicSaveJSON(s.jobsPath(), list)
}

// Health returns pure in-memory health (< 50ms, zero external probes).
func (s *SignalService) Health() map[string]any {
	s.mu.RLock()
	defer s.mu.RUnlock()
	total := len(s.sources)
	healthy := 0
	for id, src := range s.sources {
		if !src.Enabled {
			continue
		}
		fsm := s.sourceFSMs[id]
		if fsm == nil || fsm.State() == lwtkit.StateHealthy || fsm.State() == lwtkit.StateInitializing {
			healthy++
		}
	}
	var lastFetch string
	if !s.lastFetch.IsZero() {
		lastFetch = s.lastFetch.Format(time.RFC3339)
	}
	return map[string]any{
		"status":         "ok",
		"uptimeSec":      int64(time.Since(s.startedAt).Seconds()),
		"sourcesTotal":   total,
		"sourcesHealthy": healthy,
		"lastFetchAt":    lastFetch,
	}
}

// --- Sources CRUD ---

func (s *SignalService) ListSources() []model.SourceStatusView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.SourceStatusView, 0, len(s.sources))
	for id, src := range s.sources {
		v := model.SourceStatusView{
			SourceConfig: src,
			HealthState:  string(lwtkit.StateInitializing),
			LastFetchAt:  s.sourceLast[id],
		}
		if fsm := s.sourceFSMs[id]; fsm != nil {
			st, fc, oc, nr, msg, lat := fsm.Snapshot()
			v.HealthState = string(st)
			v.FailCount = fc
			v.OkCount = oc
			v.NextRetryAt = nr
			v.LastMessage = msg
			v.LastLatencyMs = lat
		}
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (s *SignalService) UpsertSource(src model.SourceConfig) (model.SourceConfig, error) {
	src.NormalizeDefaults()
	if err := src.Validate(); err != nil {
		return src, err
	}
	adp, ok := s.registry.Get(src.AdapterType)
	if !ok {
		return src, fmt.Errorf("unknown adapterType %q", src.AdapterType)
	}
	if err := adp.ValidateConfig(src.Config, src.Network); err != nil {
		return src, err
	}

	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	if prev, exists := s.sources[src.ID]; exists {
		src.CreatedAt = prev.CreatedAt
	} else {
		src.CreatedAt = now
		s.sourceFSMs[src.ID] = lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())
	}
	src.UpdatedAt = now
	s.sources[src.ID] = src
	if err := s.saveSourcesLocked(); err != nil {
		return src, err
	}
	return src, nil
}

func (s *SignalService) DeleteSource(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.sources[id]; !ok {
		return os.ErrNotExist
	}
	delete(s.sources, id)
	delete(s.sourceFSMs, id)
	return s.saveSourcesLocked()
}

// TestSource dry-runs a source (<=5 items, 10s timeout, no disk persistence).
func (s *SignalService) TestSource(ctx context.Context, id string) ([]*model.SignalItem, int64, error) {
	s.mu.RLock()
	src, ok := s.sources[id]
	s.mu.RUnlock()
	if !ok {
		return nil, 0, os.ErrNotExist
	}
	adp, ok := s.registry.Get(src.AdapterType)
	if !ok {
		return nil, 0, fmt.Errorf("adapter %q not registered", src.AdapterType)
	}
	tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	res, err := adp.Fetch(tctx, adapter.FetchRequest{
		Source:   src,
		MaxItems: 5,
		DryRun:   true,
		StateDir: s.stateDir,
	})
	if err != nil {
		return nil, 0, err
	}
	for _, it := range res.Items {
		normalizeItem(it, src)
	}
	return res.Items, res.LatencyMs, nil
}

// --- Async Fetch Runs (202 Accepted + runId) ---

func (s *SignalService) TriggerFetch(sourceID, requestID string) (*model.RunRecord, error) {
	s.mu.Lock()
	if requestID != "" {
		if existingID, ok := s.reqIndex[requestID]; ok {
			if rec, found := s.runs[existingID]; found {
				cp := *rec
				s.mu.Unlock()
				return &cp, nil
			}
		}
	}

	var targets []model.SourceConfig
	if sourceID != "" {
		src, ok := s.sources[sourceID]
		if !ok {
			s.mu.Unlock()
			return nil, os.ErrNotExist
		}
		targets = []model.SourceConfig{src}
	} else {
		for _, src := range s.sources {
			if src.Enabled {
				targets = append(targets, src)
			}
		}
	}
	s.mu.Unlock()

	flightKey := sourceID
	if flightKey == "" {
		flightKey = "all"
	}

	// SingleFlight dedup for concurrent identical manual triggers.
	s.inFlightMu.Lock()
	if activeRunID, busy := s.inFlightKeys[flightKey]; busy {
		s.inFlightMu.Unlock()
		if rec, ok := s.GetRun(activeRunID); ok {
			return rec, nil
		}
	}
	runID := "run-" + shortRandID()
	s.inFlightKeys[flightKey] = runID
	s.inFlightMu.Unlock()

	rec := &model.RunRecord{
		RunID:     runID,
		RequestID: requestID,
		Kind:      "fetch",
		SourceID:  sourceID,
		State:     "queued",
		Accepted:  true,
		StartedAt: time.Now().UTC(),
		Message:   fmt.Sprintf("queued %d source(s)", len(targets)),
	}
	s.mu.Lock()
	s.runs[runID] = rec
	if requestID != "" {
		s.reqIndex[requestID] = runID
	}
	s.saveJobsLocked()
	cp := *rec
	s.mu.Unlock()

	go s.executeFetchRun(runID, flightKey, targets)
	return &cp, nil
}

func (s *SignalService) executeFetchRun(runID, flightKey string, targets []model.SourceConfig) {
	defer func() {
		s.inFlightMu.Lock()
		if s.inFlightKeys[flightKey] == runID {
			delete(s.inFlightKeys, flightKey)
		}
		s.inFlightMu.Unlock()
	}()

	s.updateRun(runID, func(r *model.RunRecord) {
		r.State = "running"
		r.Message = fmt.Sprintf("fetching %d source(s)", len(targets))
	})
	s.sse.Broadcast("run_update", map[string]any{"runId": runID, "state": "running"})

	var wg sync.WaitGroup
	var fetched, added, l1, l2, l3, errs atomic.Int64

	for _, src := range targets {
		wg.Add(1)
		go func(sc model.SourceConfig) {
			defer wg.Done()
			s.sem <- struct{}{}
			defer func() { <-s.sem }()
			f, n, d1, d2, d3, err := s.fetchSingleSource(context.Background(), sc, runID)
			fetched.Add(int64(f))
			added.Add(int64(n))
			l1.Add(int64(d1))
			l2.Add(int64(d2))
			l3.Add(int64(d3))
			if err != nil {
				errs.Add(1)
			}
		}(src)
	}
	wg.Wait()

	finalState := "succeeded"
	if errs.Load() > 0 && len(targets) > 0 && int(errs.Load()) == len(targets) {
		finalState = "failed"
	}
	now := time.Now().UTC()
	s.updateRun(runID, func(r *model.RunRecord) {
		r.State = finalState
		r.FinishedAt = now
		r.FetchedCount = int(fetched.Load())
		r.NewCount = int(added.Load())
		r.DedupL1Count = int(l1.Load())
		r.DedupL2Count = int(l2.Load())
		r.DedupL3Count = int(l3.Load())
		r.ErrorCount = int(errs.Load())
		r.Message = fmt.Sprintf("fetched=%d new=%d l1=%d l2=%d l3=%d errors=%d",
			r.FetchedCount, r.NewCount, r.DedupL1Count, r.DedupL2Count, r.DedupL3Count, r.ErrorCount)
	})
	s.mu.Lock()
	s.lastFetch = now
	s.mu.Unlock()

	if added.Load() > 0 {
		s.invalidateDiskCacheAndScan()
		s.evaluateTopicsAndAlert(context.Background())
	}
	s.sse.Broadcast("run_update", map[string]any{
		"runId":   runID,
		"state":   finalState,
		"new":     added.Load(),
		"fetched": fetched.Load(),
	})
}

func (s *SignalService) fetchSingleSource(ctx context.Context, src model.SourceConfig, runID string) (fetched, added, l1, l2, l3 int, err error) {
	s.mu.RLock()
	fsm := s.sourceFSMs[src.ID]
	s.mu.RUnlock()
	if fsm == nil {
		fsm = lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())
	}
	if fsm.ShouldSkipProbe(time.Now().UTC()) {
		return 0, 0, 0, 0, 0, nil
	}

	adp, ok := s.registry.Get(src.AdapterType)
	if !ok {
		return 0, 0, 0, 0, 0, fmt.Errorf("unknown adapter %q", src.AdapterType)
	}
	cp, _ := s.store.GetCheckpoint(ctx, src.ID)
	tctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	res, ferr := adp.Fetch(tctx, adapter.FetchRequest{
		Source:        src,
		Checkpoint:    cp,
		MaxItems:      MaxItemsPerRun,
		QuotaExceeded: s.arch.QuotaExceeded(),
		StateDir:      s.stateDir,
	})
	if ferr != nil {
		var aerr *adapter.AdapterError
		if errors.As(ferr, &aerr) && aerr.Code == adapter.ErrCodeChallengeBlocked {
			// Challenge blocked -> enter maintenance / notify operator without retry storm
			fsm.SetMaintenance(true)
			s.notifier.SendAlert(ctx, "signal-watch:source-challenge:"+src.ID, "warning",
				"信源触发人机验证已暂停: "+src.Name, aerr.Error())
		} else {
			tr := fsm.Evaluate(lwtkit.SampleResult{Success: false, Message: ferr.Error(), ObservedAt: time.Now().UTC()})
			if tr.ShouldAlert {
				s.notifier.SendAlert(ctx, "signal-watch:source-unhealthy:"+src.ID, "warning",
					"信源采集异常: "+src.Name, fmt.Sprintf("%s -> %s: %s", tr.From, tr.To, tr.Reason))
			}
		}
		return 0, 0, 0, 0, 0, ferr
	}

	tr := fsm.Evaluate(lwtkit.SampleResult{Success: true, LatencyMs: res.LatencyMs, Message: "ok", ObservedAt: time.Now().UTC()})
	if tr.ShouldAlert {
		s.notifier.SendAlert(ctx, "signal-watch:source-recovered:"+src.ID, "info",
			"信源采集已恢复: "+src.Name, "source returned to Healthy")
	}

	s.mu.Lock()
	s.sourceLast[src.ID] = time.Now().UTC()
	s.mu.Unlock()

	if res.NotModified || len(res.Items) == 0 {
		if res.NextCheckpoint != nil {
			res.NextCheckpoint.LastRunID = runID
			_ = s.store.UpsertItemsAndCheckpoint(ctx, nil, res.NextCheckpoint)
		}
		return 0, 0, 0, 0, 0, nil
	}

	fetched = len(res.Items)
	var toPersist []*model.SignalItem
	changed := make(map[string]*model.SignalItem)
	for _, it := range res.Items {
		if len(toPersist) >= MaxItemsPerRun {
			break
		}
		normalizeItem(it, src)
		dec, derr := s.store.ClassifyDedup(ctx, it)
		if derr != nil {
			continue
		}
		switch dec.Level {
		case "L1":
			l1++
			_ = s.store.UpdateItemMetrics(ctx, dec.DuplicateOf, it.Metrics)
			continue
		case "L2_exact":
			l2++
		case "L2_revision":
			l2++
			if src.NotifyRevisions && !it.ContentDegraded && !it.BodyTruncated {
				changed[it.ItemID] = it
			}
		case "L3_near":
			l3++
		}
		it.Dedup.ClusterID = dec.ClusterID
		it.Dedup.DuplicateOf = dec.DuplicateOf
		it.Dedup.Revision = dec.Revision
		toPersist = append(toPersist, it)
	}

	if len(toPersist) > 0 {
		if err := s.arch.AppendItems(toPersist); err != nil {
			return fetched, 0, l1, l2, l3, err
		}
	}
	if res.NextCheckpoint != nil {
		res.NextCheckpoint.LastRunID = runID
	}
	if err := s.store.UpsertItemsAndCheckpoint(ctx, toPersist, res.NextCheckpoint); err != nil {
		return fetched, len(toPersist), l1, l2, l3, err
	}
	// Only notify after the checkpoint and the revised item are durable.
	for _, it := range changed {
		key := fmt.Sprintf("signal-watch:revision:%s:%s:%d", src.ID, it.ItemID, it.Dedup.Revision)
		s.notifier.SendAlert(ctx, key, "info", "风向监控 · 条目内容变化", src.Name+" · "+it.Title+"（请核对官方原文）")
	}
	return fetched, len(toPersist), l1, l2, l3, nil
}

func normalizeItem(it *model.SignalItem, src model.SourceConfig) {
	if it.SourceID == "" {
		it.SourceID = src.ID
	}
	if it.SourceFamily == "" {
		it.SourceFamily = src.SourceFamily
	}
	if it.Category == "" {
		it.Category = src.Category
	}
	normURL, dom := dedup.NormalizeURL(it.CanonicalURL)
	if normURL != "" {
		it.CanonicalURL = normURL
	}
	if it.Domain == "" {
		it.Domain = dom
	}
	if it.ExternalUID == "" {
		it.ExternalUID = it.CanonicalURL
	}
	if it.FetchedAt.IsZero() {
		it.FetchedAt = time.Now().UTC()
	}
	if it.PublishedAt.IsZero() {
		it.PublishedAt = it.FetchedAt
		it.PublishedEstimated = true
	}
	if it.Lang == "" {
		it.Lang = dedup.DetectLang(it.Title + " " + it.Summary)
	}
	it.Dedup.CanonicalKey = dedup.CanonicalKey(it.SourceID, it.ExternalUID, it.CanonicalURL)
	if it.ItemID == "" {
		it.ItemID = model.ComputeItemID(it.SourceID, it.ExternalUID)
	}
	bodyForHash := it.BodyText
	if bodyForHash == "" {
		bodyForHash = it.Summary
	}
	it.Dedup.ContentSHA256 = dedup.ContentSHA256(it.Title, bodyForHash)
	it.Dedup.SimHash64 = dedup.SimHash64(it.Title, bodyForHash)
	if it.Dedup.ClusterID == "" {
		it.Dedup.ClusterID = it.ItemID
	}
	if it.Dedup.Revision <= 0 {
		it.Dedup.Revision = 1
	}
}

// --- Async Shadow DB Reindex (202 Accepted + jobId) ---

func (s *SignalService) TriggerReindex(requestID string) (*model.RunRecord, error) {
	s.mu.Lock()
	if requestID != "" {
		if existingID, ok := s.reqIndex[requestID]; ok {
			if rec, found := s.runs[existingID]; found {
				cp := *rec
				s.mu.Unlock()
				return &cp, nil
			}
		}
	}
	s.mu.Unlock()

	if !s.reindexLock.CompareAndSwap(false, true) {
		return nil, fmt.Errorf("reindex already in progress")
	}

	jobID := "reindex-" + shortRandID()
	rec := &model.RunRecord{
		RunID:     jobID,
		RequestID: requestID,
		Kind:      "reindex",
		State:     "queued",
		Accepted:  true,
		StartedAt: time.Now().UTC(),
		Message:   "queued shadow db rebuild",
	}
	s.mu.Lock()
	s.runs[jobID] = rec
	if requestID != "" {
		s.reqIndex[requestID] = jobID
	}
	s.saveJobsLocked()
	s.mu.Unlock()

	go func() {
		defer s.reindexLock.Store(false)
		s.updateRun(jobID, func(r *model.RunRecord) {
			r.State = "running"
			r.Message = "rebuilding shadow sqlite index from archives"
		})
		s.sse.Broadcast("reindex_update", map[string]any{"runId": jobID, "state": "running"})

		total, err := s.store.RebuildShadow(context.Background(), s.arch)
		now := time.Now().UTC()
		if err != nil {
			s.updateRun(jobID, func(r *model.RunRecord) {
				r.State = "failed"
				r.FinishedAt = now
				r.ErrorCount = 1
				r.Message = err.Error()
			})
			s.sse.Broadcast("reindex_update", map[string]any{"runId": jobID, "state": "failed", "error": err.Error()})
			return
		}
		s.updateRun(jobID, func(r *model.RunRecord) {
			r.State = "succeeded"
			r.FinishedAt = now
			r.FetchedCount = int(total)
			r.Message = fmt.Sprintf("rebuilt shadow index with %d items", total)
		})
		s.sse.Broadcast("reindex_update", map[string]any{"runId": jobID, "state": "succeeded", "total": total})
	}()

	cp := *rec
	return &cp, nil
}

func (s *SignalService) updateRun(runID string, fn func(*model.RunRecord)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.runs[runID]; ok {
		fn(r)
		s.saveJobsLocked()
	}
}

func (s *SignalService) GetRun(runID string) (*model.RunRecord, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	r, ok := s.runs[runID]
	if !ok {
		return nil, false
	}
	cp := *r
	return &cp, true
}

func (s *SignalService) ListRuns(limit int) []model.RunRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.RunRecord, 0, len(s.runs))
	for _, r := range s.runs {
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.After(out[j].StartedAt) })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// --- Topics & Trends ---

func (s *SignalService) ListTopics() []model.TopicConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.TopicConfig, 0, len(s.topics))
	for _, t := range s.topics {
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (s *SignalService) UpsertTopic(t model.TopicConfig) (model.TopicConfig, error) {
	t.NormalizeDefaults()
	if err := t.Validate(); err != nil {
		return t, err
	}
	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	if prev, ok := s.topics[t.ID]; ok {
		t.CreatedAt = prev.CreatedAt
	} else {
		t.CreatedAt = now
	}
	t.UpdatedAt = now
	s.topics[t.ID] = t
	s.topicFSMs[t.ID] = trend.NewTopicBurstFSM(t)
	if err := s.saveTopicsLocked(); err != nil {
		return t, err
	}
	return t, nil
}

func (s *SignalService) DeleteTopic(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.topics[id]; !ok {
		return os.ErrNotExist
	}
	delete(s.topics, id)
	delete(s.topicFSMs, id)
	return s.saveTopicsLocked()
}

func (s *SignalService) ComputeTrends(ctx context.Context, window, categoryFilter string) []model.TrendMetrics {
	s.mu.RLock()
	topics := make([]model.TopicConfig, 0, len(s.topics))
	for _, t := range s.topics {
		if t.Enabled {
			topics = append(topics, t)
		}
	}
	s.mu.RUnlock()

	out := make([]model.TrendMetrics, 0, len(topics))
	for _, t := range topics {
		if categoryFilter != "" && len(t.Categories) > 0 && !containsStr(t.Categories, categoryFilter) {
			continue
		}
		tm := s.ComputeSingleTrend(ctx, t, window)
		out = append(out, tm)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Momentum > out[j].Momentum })
	return out
}

func (s *SignalService) ComputeTrendByID(ctx context.Context, topicID, window string) (model.TrendMetrics, error) {
	s.mu.RLock()
	t, ok := s.topics[topicID]
	s.mu.RUnlock()
	if !ok {
		return model.TrendMetrics{}, os.ErrNotExist
	}
	return s.ComputeSingleTrend(ctx, t, window), nil
}

func (s *SignalService) ComputeSingleTrend(ctx context.Context, t model.TopicConfig, window string) model.TrendMetrics {
	now := time.Now().UTC()
	var dur time.Duration
	switch window {
	case "7d":
		dur = 7 * 24 * time.Hour
	case "14d":
		dur = 14 * 24 * time.Hour
	default:
		window = "24h"
		dur = 24 * time.Hour
	}

	items, _ := s.store.ListItemsInWindow(ctx, t.Categories, now.Add(-dur).Unix(), now.Unix())
	weights, cov := s.familyWeightsAndCoverage()
	clusters, rawCount := trend.BuildClustersFromItems(items, t, weights)
	hist, _ := s.store.GetHistoricalEffectiveVolumes(ctx, t.ID, now.Format("2006-01-02"), 14)

	tm := trend.ComputeMetrics(trend.ComputeInput{
		Topic:             t,
		Window:            window,
		Clusters:          clusters,
		RawCount:          rawCount,
		HistoricalVolumes: hist,
		FamiliesTotal:     len(t.SourceFamilies),
		CoverageRatio:     cov,
		SentimentMethod:   "lexicon",
		ComputedAt:        now,
	})

	s.mu.RLock()
	fsm := s.topicFSMs[t.ID]
	s.mu.RUnlock()
	if fsm != nil {
		tm.FSMState = string(fsm.State())
	} else {
		tm.FSMState = string(trend.BurstNormal)
	}
	return tm
}

func (s *SignalService) evaluateTopicsAndAlert(ctx context.Context) {
	s.mu.RLock()
	topics := make([]model.TopicConfig, 0, len(s.topics))
	for _, t := range s.topics {
		if t.Enabled {
			topics = append(topics, t)
		}
	}
	s.mu.RUnlock()

	now := time.Now().UTC()
	dateStr := now.Format("2006-01-02")
	for _, t := range topics {
		tm := s.ComputeSingleTrend(ctx, t, "24h")
		_ = s.store.SaveTrendSnapshot(ctx, t.ID, dateStr, tm)

		s.mu.RLock()
		fsm := s.topicFSMs[t.ID]
		s.mu.RUnlock()
		if fsm == nil {
			continue
		}
		tr := fsm.Evaluate(tm, now)
		if tr.Changed {
			s.sse.Broadcast("trend_transition", map[string]any{
				"topicId":  t.ID,
				"from":     tr.From,
				"to":       tr.To,
				"momentum": tm.Momentum,
			})
		}
		if tr.ShouldAlert {
			dedupeKey := fmt.Sprintf("signal-watch:%s:%s", t.ID, dateStr)
			msg := fmt.Sprintf("主题「%s」风向突增确认：动量 Mt=%.2f (Zt=%.2f, Rt=%.2f, 有效声量=%.2f, 簇数=%d, 收缩情绪=%.2f)",
				t.Name, tm.Momentum, tm.BurstScore, tm.Resonance, tm.EffectiveVolume, tm.ClusterCount, tm.SentimentShrunk)
			s.notifier.SendAlert(ctx, dedupeKey, "warning", "风向哨兵突增告警: "+t.Name, msg)
		}
	}
}

func (s *SignalService) familyWeightsAndCoverage() (map[string]float64, float64) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	weights := map[string]float64{}
	enabled, healthy := 0, 0
	for id, src := range s.sources {
		weights[src.SourceFamily] = src.FamilyWeight
		if !src.Enabled {
			continue
		}
		enabled++
		fsm := s.sourceFSMs[id]
		if fsm == nil || fsm.State() == lwtkit.StateHealthy || fsm.State() == lwtkit.StateInitializing || fsm.State() == lwtkit.StateRecovering {
			healthy++
		}
	}
	if enabled == 0 {
		return weights, 1.0
	}
	return weights, float64(healthy) / float64(enabled)
}

// --- Stats with 30s TTL async disk cache ---

func (s *SignalService) Stats(ctx context.Context) model.StatsSnapshot {
	totalItems, totalClusters := s.store.Counts(ctx)
	var dedupRatio float64
	if totalItems > 0 {
		dedupRatio = float64(totalItems-totalClusters) / float64(totalItems)
	}

	s.mu.RLock()
	srcTotal := len(s.sources)
	srcEnabled := 0
	srcHealthy := 0
	for id, src := range s.sources {
		if src.Enabled {
			srcEnabled++
			fsm := s.sourceFSMs[id]
			if fsm == nil || fsm.State() == lwtkit.StateHealthy || fsm.State() == lwtkit.StateInitializing {
				srcHealthy++
			}
		}
	}
	lastFetch := s.lastFetch
	s.mu.RUnlock()

	cov := 1.0
	if srcEnabled > 0 {
		cov = float64(srcHealthy) / float64(srcEnabled)
	}

	s.diskMu.RLock()
	dBytes := s.diskBytes
	dFiles := s.diskFiles
	dScanned := s.diskScannedAt
	stale := time.Since(dScanned) > DiskStatsTTL
	s.diskMu.RUnlock()
	if stale {
		s.triggerAsyncDiskScan()
	}

	usedToday, capToday := s.arch.DailyWriteUsage()
	return model.StatsSnapshot{
		TotalItems:      totalItems,
		TotalClusters:   totalClusters,
		DedupRatio:      dedupRatio,
		SourcesTotal:    srcTotal,
		SourcesEnabled:  srcEnabled,
		SourcesHealthy:  srcHealthy,
		CoverageRatio:   cov,
		ArchiveBytes:    dBytes,
		ArchiveFiles:    dFiles,
		DailyWriteBytes: usedToday,
		DailyWriteCap:   capToday,
		DiskScannedAt:   dScanned,
		DiskCacheStale:  stale,
		LastFetchAt:     lastFetch,
	}
}

func (s *SignalService) invalidateDiskCacheAndScan() {
	s.diskMu.Lock()
	s.diskScannedAt = time.Time{}
	s.diskMu.Unlock()
	s.triggerAsyncDiskScan()
}

func (s *SignalService) triggerAsyncDiskScan() {
	s.diskMu.Lock()
	if s.diskScanning {
		s.diskMu.Unlock()
		return
	}
	s.diskScanning = true
	s.diskMu.Unlock()
	go func() {
		b, f := s.arch.ScanDiskUsage()
		s.diskMu.Lock()
		s.diskBytes = b
		s.diskFiles = f
		s.diskScannedAt = time.Now().UTC()
		s.diskScanning = false
		s.diskMu.Unlock()
	}()
}

func (s *SignalService) runScheduledChecks() {
	s.mu.RLock()
	var due []model.SourceConfig
	now := time.Now().UTC()
	for id, src := range s.sources {
		if !src.Enabled || strings.TrimSpace(src.Schedule) == "" {
			continue
		}
		interval := parseScheduleInterval(src.Schedule)
		if interval <= 0 {
			continue
		}
		last := s.sourceLast[id]
		if last.IsZero() || now.Sub(last) >= interval {
			due = append(due, src)
		}
	}
	s.mu.RUnlock()
	for _, src := range due {
		_, _ = s.TriggerFetch(src.ID, "")
	}
}

func parseScheduleInterval(spec string) time.Duration {
	spec = strings.TrimSpace(spec)
	if d, err := time.ParseDuration(spec); err == nil && d >= time.Minute {
		return d
	}
	// Simple cron interval recognition: "*/N * * * *" or "0 */H * * *"
	fields := strings.Fields(spec)
	if len(fields) == 5 {
		if strings.HasPrefix(fields[0], "*/") {
			var m int
			if _, err := fmt.Sscanf(fields[0], "*/%d", &m); err == nil && m > 0 {
				return time.Duration(m) * time.Minute
			}
		}
		if strings.HasPrefix(fields[1], "*/") {
			var h int
			if _, err := fmt.Sscanf(fields[1], "*/%d", &h); err == nil && h > 0 {
				return time.Duration(h) * time.Hour
			}
		}
	}
	return 30 * time.Minute
}

func containsStr(arr []string, v string) bool {
	for _, x := range arr {
		if x == v {
			return true
		}
	}
	return false
}

func shortRandID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
