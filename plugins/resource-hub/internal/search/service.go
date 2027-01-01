package search

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/processor"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/security"
	"linuxwebtool.local/resource-hub/internal/storage"
)

type cacheEntry struct {
	page      domain.SearchPage
	expiresAt time.Time
}

type sessionRuntime struct {
	mu      sync.RWMutex
	session domain.SearchSession
	cancel  context.CancelFunc
}

type Service struct {
	global   chan struct{}
	hosts    map[string]chan struct{}
	registry *provider.Registry
	store    *storage.Store
	rc       provider.RuntimeContext

	mu       sync.RWMutex
	sessions map[string]*sessionRuntime
	cache    map[string]cacheEntry
	lastHit  map[string]time.Time
}

func NewService(registry *provider.Registry, store *storage.Store, rc provider.RuntimeContext) *Service {
	return &Service{global: make(chan struct{}, 8), hosts: map[string]chan struct{}{},
		registry: registry,
		store:    store,
		rc:       rc,
		sessions: make(map[string]*sessionRuntime),
		cache:    make(map[string]cacheEntry),
		lastHit:  make(map[string]time.Time),
	}
}

func newID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

// StartSearch launches an async federated search across selected enabled providers.
func (s *Service) StartSearch(_ context.Context, q domain.SearchQuery) (domain.SearchSession, error) {
	generation := s.registry.Generation()
	targets := s.selectProviders(q)
	if len(targets) == 0 {
		return domain.SearchSession{}, domain.ErrBadRequest("NO_MATCHING_PROVIDERS", "没有匹配当前筛选条件的已启用来源")
	}

	if s.store != nil && strings.TrimSpace(q.Keyword) != "" {
		_ = s.store.AddHistory(domain.SearchHistoryEntry{
			ID:        newID("hist"),
			Keyword:   strings.TrimSpace(q.Keyword),
			Type:      q.Type,
			SourceIDs: q.SourceIDs,
			CreatedAt: time.Now().UTC(),
		})
	}

	ctx, cancel := context.WithCancel(context.Background())

	sid := newID("srch")
	sess := domain.SearchSession{
		ID:        sid,
		Query:     q,
		Status:    "running",
		CreatedAt: time.Now().UTC(),
		Sources:   make(map[string]domain.SourceSearchStatus, len(targets)),
	}
	for _, p := range targets {
		info := p.Info()
		sess.Sources[info.ID] = domain.SourceSearchStatus{
			SourceID:   info.ID,
			SourceName: info.Name,
			Status:     "pending",
			Items:      []domain.Resource{},
		}
	}

	rt := &sessionRuntime{
		session: sess,
		cancel:  cancel,
	}
	s.mu.Lock()
	for id, old := range s.sessions {
		old.mu.RLock()
		expired := old.session.CompletedAt != nil && time.Since(*old.session.CompletedAt) > 30*time.Minute
		old.mu.RUnlock()
		if expired {
			delete(s.sessions, id)
		}
	}
	s.sessions[sid] = rt
	s.mu.Unlock()

	var wg sync.WaitGroup
	for _, p := range targets {
		wg.Add(1)
		go func(prov provider.Provider) {
			defer wg.Done()
			s.runSingleProvider(ctx, rt, prov, q, generation)
		}(p)
	}

	go func() {
		wg.Wait()
		defer cancel()
		now := time.Now().UTC()
		rt.mu.Lock()
		if rt.session.Status == "running" {
			rt.session.Status = "completed"
		}
		rt.session.CompletedAt = &now
		rt.mu.Unlock()
	}()

	return s.snapshot(rt), nil
}

func (s *Service) runSingleProvider(ctx context.Context, rt *sessionRuntime, prov provider.Provider, q domain.SearchQuery, generation uint64) {
	info := prov.Info()
	limits := info.Limits.WithDefaults()
	start := time.Now()

	cacheQuery := q
	cacheQuery.SourceIDs = nil
	queryJSON, _ := json.Marshal(cacheQuery)
	cacheKey := fmt.Sprintf("%d:%s:%s", generation, info.ID, queryJSON)
	if cached, ok := s.getCache(cacheKey); ok {
		s.updateSourceStatus(rt, info.ID, func(st *domain.SourceSearchStatus) {
			st.Items = cached.Items
			st.NextCursor = cached.NextCursor
			st.Cached = true
			st.LatencyMs = time.Since(start).Milliseconds()
			if len(cached.Items) == 0 {
				st.Status = "empty"
			} else {
				st.Status = "ok"
			}
		})
		return
	}

	// Enforce per-source rate limit (RPS).
	if err := s.waitRateLimit(ctx, info.ID, limits.RPS); err != nil {
		s.updateSourceStatus(rt, info.ID, func(st *domain.SourceSearchStatus) {
			st.Status = "cancelled"
			st.ErrorCode = "SEARCH_CANCELLED"
			st.ErrorMsg = "搜索已取消"
			st.LatencyMs = time.Since(start).Milliseconds()
		})
		return
	}

	release, err := s.acquire(ctx, info.ID)
	if err != nil {
		s.updateSourceStatus(rt, info.ID, func(st *domain.SourceSearchStatus) { st.Status = "cancelled" })
		return
	}
	defer release()
	pCtx, cancel := context.WithTimeout(ctx, time.Duration(limits.TimeoutSec)*time.Second)
	defer cancel()

	page, err := prov.Search(pCtx, q, q.Cursor)
	if err == nil && s.store != nil && info.Builtin && (info.ID == "gov-cn" || info.ID == "federal-register" || info.ID == "govuk") {
		err = s.store.RecordCatalog(page.Items)
	}
	elapsed := time.Since(start).Milliseconds()

	if err != nil {
		s.updateSourceStatus(rt, info.ID, func(st *domain.SourceSearchStatus) {
			st.LatencyMs = elapsed
			if errors.Is(err, context.Canceled) || ctx.Err() == context.Canceled {
				st.Status = "cancelled"
				st.ErrorCode = "SEARCH_CANCELLED"
				st.ErrorMsg = "搜索已取消"
				return
			}
			if errors.Is(err, context.DeadlineExceeded) || pCtx.Err() == context.DeadlineExceeded {
				st.Status = "timeout"
				st.ErrorCode = "SOURCE_TIMEOUT"
				st.ErrorMsg = "来源请求超时"
				st.Retryable = true
				return
			}
			ae := domain.AsAppError(err)
			st.Status = "error"
			st.ErrorCode = ae.Code
			st.ErrorMsg = security.RedactText(ae.Message)
			st.Retryable = ae.Retryable
		})
		return
	}

	if len(q.Filters) > 0 {
		filtered := make([]domain.Resource, 0, len(page.Items))
		for _, item := range page.Items {
			if matches(item, q) {
				filtered = append(filtered, item)
			}
		}
		page.Items = filtered
		page.Total = len(filtered)
	}
	if page.Items == nil {
		page.Items = []domain.Resource{}
	}
	s.setCache(cacheKey, page, time.Duration(limits.CacheTTLSec)*time.Second)

	s.updateSourceStatus(rt, info.ID, func(st *domain.SourceSearchStatus) {
		st.Items = page.Items
		st.NextCursor = page.NextCursor
		st.LatencyMs = elapsed
		if len(page.Items) == 0 {
			st.Status = "empty"
		} else {
			st.Status = "ok"
		}
	})
}

func (s *Service) updateSourceStatus(rt *sessionRuntime, sourceID string, fn func(*domain.SourceSearchStatus)) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	st := rt.session.Sources[sourceID]
	fn(&st)
	rt.session.Sources[sourceID] = st
}

func (s *Service) GetSession(id string) (domain.SearchSession, error) {
	s.mu.RLock()
	rt, ok := s.sessions[id]
	s.mu.RUnlock()
	if !ok {
		return domain.SearchSession{}, domain.ErrNotFound("SEARCH_NOT_FOUND", "搜索会话不存在")
	}
	return s.snapshot(rt), nil
}

func (s *Service) CancelSession(id string) (domain.SearchSession, error) {
	s.mu.RLock()
	rt, ok := s.sessions[id]
	s.mu.RUnlock()
	if !ok {
		return domain.SearchSession{}, domain.ErrNotFound("SEARCH_NOT_FOUND", "搜索会话不存在")
	}
	rt.cancel()
	now := time.Now().UTC()
	rt.mu.Lock()
	rt.session.Status = "cancelled"
	rt.session.CompletedAt = &now
	for k, st := range rt.session.Sources {
		if st.Status == "pending" {
			st.Status = "cancelled"
			rt.session.Sources[k] = st
		}
	}
	rt.mu.Unlock()
	return s.snapshot(rt), nil
}

func (s *Service) snapshot(rt *sessionRuntime) domain.SearchSession {
	rt.mu.RLock()
	defer rt.mu.RUnlock()
	cp := rt.session
	cp.Sources = make(map[string]domain.SourceSearchStatus, len(rt.session.Sources))
	for k, v := range rt.session.Sources {
		cp.Sources[k] = v
	}
	return cp
}

func (s *Service) selectProviders(q domain.SearchQuery) []provider.Provider {
	enabled := s.registry.ListEnabled()
	wantIDs := make(map[string]bool, len(q.SourceIDs))
	for _, id := range q.SourceIDs {
		if strings.TrimSpace(id) != "" {
			wantIDs[strings.TrimSpace(id)] = true
		}
	}
	var out []provider.Provider
	for _, p := range enabled {
		info := p.Info()
		if len(wantIDs) > 0 && !wantIDs[info.ID] {
			continue
		}
		if q.Type != "" && !containsString(info.ResourceTypes, q.Type) {
			continue
		}
		out = append(out, p)
	}
	return out
}

func (s *Service) getCache(key string) (domain.SearchPage, bool) {
	s.mu.RLock()
	entry, ok := s.cache[key]
	s.mu.RUnlock()
	if !ok || time.Now().After(entry.expiresAt) {
		return domain.SearchPage{}, false
	}
	return entry.page, true
}

func (s *Service) setCache(key string, page domain.SearchPage, ttl time.Duration) {
	if ttl <= 0 {
		return
	}
	s.mu.Lock()
	if len(s.cache) >= 512 {
		for k, v := range s.cache {
			if time.Now().After(v.expiresAt) {
				delete(s.cache, k)
			}
		}
		if len(s.cache) >= 512 {
			for k := range s.cache {
				delete(s.cache, k)
				break
			}
		}
	}
	s.cache[key] = cacheEntry{
		page:      page,
		expiresAt: time.Now().Add(ttl),
	}
	s.mu.Unlock()
}

func (s *Service) waitRateLimit(ctx context.Context, sourceID string, rps int) error {
	if rps <= 0 {
		rps = 1
	}
	minInterval := time.Second / time.Duration(rps)
	s.mu.Lock()
	last := s.lastHit[sourceID]
	now := time.Now()
	wait := time.Duration(0)
	if !last.IsZero() && now.Sub(last) < minInterval {
		wait = minInterval - now.Sub(last)
		s.lastHit[sourceID] = last.Add(minInterval)
	} else {
		s.lastHit[sourceID] = now
	}
	s.mu.Unlock()

	if wait <= 0 {
		return nil
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Detail resolves a single resource by internal resourceId.
func (s *Service) Detail(ctx context.Context, resourceID string) (domain.Resource, error) {
	sourceID, externalID, ok := provider.ParseResourceID(resourceID)
	if !ok {
		return domain.Resource{}, domain.ErrBadRequest("INVALID_RESOURCE_ID", "资源 ID 格式非法")
	}
	prov, ok := s.registry.Get(sourceID)
	if !ok {
		return domain.Resource{}, domain.ErrNotFound("SOURCE_NOT_FOUND", "所属来源不存在")
	}
	if !prov.Info().Enabled {
		return domain.Resource{}, domain.ErrForbidden("DISABLED", "来源已禁用")
	}
	return prov.Detail(ctx, externalID)
}

// Preview returns a bounded plain-text preview (up to 16 KiB) for a resource.
func (s *Service) Preview(ctx context.Context, resourceID, formatID string) (domain.PreviewResult, error) {
	sourceID, externalID, ok := provider.ParseResourceID(resourceID)
	if !ok {
		return domain.PreviewResult{}, domain.ErrBadRequest("INVALID_RESOURCE_ID", "资源 ID 格式非法")
	}
	prov, ok := s.registry.Get(sourceID)
	if !ok {
		return domain.PreviewResult{}, domain.ErrNotFound("SOURCE_NOT_FOUND", "所属来源不存在")
	}
	if !prov.Info().Enabled || !slices.Contains(prov.Info().Capabilities, domain.CapPreview) {
		return domain.PreviewResult{}, domain.ErrForbidden("PREVIEW_FORBIDDEN", "来源未启用或不支持预览")
	}
	res, err := prov.Detail(ctx, externalID)
	if err != nil {
		return domain.PreviewResult{}, err
	}
	plan, err := prov.Resolve(ctx, externalID, formatID)
	if err != nil {
		return domain.PreviewResult{}, err
	}

	const maxPreviewBytes = 16 * 1024
	var raw []byte
	truncated := false

	switch plan.Kind {
	case "inline-text":
		raw = []byte(plan.InlineText)
		if len(raw) > maxPreviewBytes {
			raw = raw[:maxPreviewBytes]
			truncated = true
		}
	case "local-file":
		f, err := os.Open(plan.LocalPath)
		if err != nil {
			return domain.PreviewResult{}, domain.ErrNotFound("LOCAL_FILE_READ_FAILED", "无法读取本地预览文件")
		}
		defer f.Close()
		buf, err := io.ReadAll(io.LimitReader(f, maxPreviewBytes+1))
		if err != nil {
			return domain.PreviewResult{}, err
		}
		if len(buf) > maxPreviewBytes {
			buf = buf[:maxPreviewBytes]
			truncated = true
		}
		raw = buf
	case "http":
		cfg, _ := s.registry.GetConfig(sourceID)
		client := s.rc.NewHTTPClient(cfg)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, plan.URL, nil)
		if err != nil {
			return domain.PreviewResult{}, err
		}
		for k, v := range plan.Headers {
			req.Header.Set(k, v)
		}
		if req.URL.Hostname() != "api.github.com" {
			req.Header.Set("Range", "bytes=0-16383")
		}
		req.Header.Set("User-Agent", "LWT-ResourceHub/0.1")
		resp, err := client.Do(req)
		if err != nil {
			return domain.PreviewResult{}, domain.ErrUpstream("PREVIEW_FETCH_FAILED", "获取预览内容失败", true, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
			return domain.PreviewResult{}, domain.ErrUpstream("PREVIEW_HTTP_ERROR", "远端预览接口返回异常状态", resp.StatusCode >= 500, nil)
		}
		buf, err := io.ReadAll(io.LimitReader(resp.Body, maxPreviewBytes+1))
		if err != nil {
			return domain.PreviewResult{}, err
		}
		if len(buf) > maxPreviewBytes {
			buf = buf[:maxPreviewBytes]
			truncated = true
		}
		raw = buf
	default:
		return domain.PreviewResult{}, domain.ErrBadRequest("PREVIEW_UNSUPPORTED", "当前资源不支持文本预览")
	}

	if truncated {
		raw = processor.TrimTruncatedTrailingBytes(raw, plan.Encoding)
	}
	decoded := processor.DecodeToUTF8(ctx, raw, plan.Encoding)
	return domain.PreviewResult{
		ResourceID:   res.ID,
		FormatID:     formatID,
		Title:        res.Title,
		Encoding:     decoded.DetectedEncoding,
		NeedsConfirm: decoded.NeedsConfirm,
		Truncated:    truncated,
		RightsStatus: res.RightsStatus,
		License:      res.License,
		DetailURL:    res.DetailURL,
		Text:         decoded.Text,
	}, nil
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if strings.EqualFold(s, target) {
			return true
		}
	}
	return false
}
