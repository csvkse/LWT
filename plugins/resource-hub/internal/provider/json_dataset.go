package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

type poetryRecord struct {
	ID         string   `json:"id"`
	Title      string   `json:"title"`
	Author     string   `json:"author"`
	Paragraphs []string `json:"paragraphs"`
	Collection string   `json:"collection,omitempty"`
}

type poetryIndex struct {
	DatasetVersion string         `json:"datasetVersion"`
	SyncedAt       time.Time      `json:"syncedAt"`
	Items          []poetryRecord `json:"items"`
}

type JSONDatasetProvider struct {
	cfg    domain.SourceConfig
	rc     RuntimeContext
	client *http.Client

	mu    sync.RWMutex
	index *poetryIndex
}

func NewJSONDatasetProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	p := &JSONDatasetProvider{
		cfg:    cfg,
		rc:     rc,
		client: rc.NewHTTPClient(cfg),
	}
	_ = p.loadIndexFromDisk()
	return p, nil
}

func (p *JSONDatasetProvider) Info() domain.ProviderInfo {
	return domain.ProviderInfo{
		ID:            p.cfg.ID,
		Name:          p.cfg.Name,
		Description:   p.cfg.Description,
		Adapter:       p.cfg.Adapter,
		Enabled:       p.cfg.Enabled,
		Builtin:       p.cfg.Builtin,
		ResourceTypes: p.cfg.ResourceTypes,
		Capabilities:  p.cfg.Capabilities,
		RightsStatus:  p.cfg.RightsStatus,
		License:       p.cfg.License,
		Limits:        p.cfg.Limits.WithDefaults(),
		AllowedHosts:  p.cfg.AllowedHosts,
	}
}

func (p *JSONDatasetProvider) indexPath() (string, error) {
	if p.rc.Layout.Indexes == "" {
		return "", fmt.Errorf("indexes directory not configured")
	}
	return security.SafeJoin(p.rc.Layout.Indexes, p.cfg.ID+".dataset.json")
}

func (p *JSONDatasetProvider) loadIndexFromDisk() error {
	idxPath, err := p.indexPath()
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(idxPath)
	if err != nil {
		return err
	}
	var idx poetryIndex
	if err := json.Unmarshal(raw, &idx); err != nil {
		return err
	}
	p.mu.Lock()
	p.index = &idx
	p.mu.Unlock()
	return nil
}

func (p *JSONDatasetProvider) shardPaths() []string {
	var paths []string
	if raw := strings.TrimSpace(p.cfg.Options["paths"]); raw != "" {
		for _, part := range strings.Split(raw, ",") {
			part = strings.TrimSpace(part)
			if part != "" {
				paths = append(paths, part)
			}
		}
	}
	if len(paths) == 0 && strings.TrimSpace(p.cfg.Path) != "" {
		paths = append(paths, strings.TrimSpace(p.cfg.Path))
	}
	// Bound shard fan-out to prevent resource exhaustion.
	if len(paths) > 16 {
		paths = paths[:16]
	}
	return paths
}

func (p *JSONDatasetProvider) Sync(ctx context.Context) (domain.SyncResult, error) {
	paths := p.shardPaths()
	if len(paths) == 0 {
		return domain.SyncResult{}, domain.ErrBadRequest("MISSING_DATASET_PATH", "数据集未配置路径")
	}
	limits := p.cfg.Limits.WithDefaults()
	dsVersion := p.cfg.Options["datasetVersion"]
	if dsVersion == "" {
		dsVersion = "v1"
	}

	var records []poetryRecord
	seenIDs := make(map[string]bool)
	var totalBytes int64
	shardsLoaded := 0

	for shardIdx, shardPath := range paths {
		reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, shardPath, p.cfg.Query, nil)
		if err != nil {
			return domain.SyncResult{}, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
		if err != nil {
			return domain.SyncResult{}, err
		}
		req.Header.Set("Accept", "application/json")
		for k, v := range p.cfg.Headers {
			req.Header.Set(k, v)
		}
		req.Header.Set("User-Agent", "LWT-ResourceHub/0.2")

		resp, err := p.client.Do(req)
		if err != nil {
			return domain.SyncResult{}, domain.ErrUpstream("DATASET_FETCH_FAILED", "拉取 JSON 数据集失败", true, err)
		}
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			return domain.SyncResult{}, domain.ErrUpstream("DATASET_HTTP_ERROR",
				fmt.Sprintf("数据集接口返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500 || resp.StatusCode == 429, nil)
		}
		remaining := limits.MaxResponseBytes - totalBytes
		if remaining <= 0 {
			_ = resp.Body.Close()
			return domain.SyncResult{}, domain.ErrUpstream("RESPONSE_TOO_LARGE", "数据集总大小超出限制", false, nil)
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, remaining+1))
		_ = resp.Body.Close()
		if err != nil {
			return domain.SyncResult{}, err
		}
		if int64(len(body)) > remaining {
			return domain.SyncResult{}, domain.ErrUpstream("RESPONSE_TOO_LARGE", "数据集超出大小限制", false, nil)
		}
		totalBytes += int64(len(body))

		// Support real chinese-poetry schema variants:
		// 全唐诗: title, author, paragraphs, id
		// 宋词:   rhythmic, author, paragraphs
		// 诗经:   title, chapter, section, content
		var rawItems []struct {
			ID         string   `json:"id"`
			Title      string   `json:"title"`
			Rhythmic   string   `json:"rhythmic"`
			Author     string   `json:"author"`
			Paragraphs []string `json:"paragraphs"`
			Content    []string `json:"content"`
			Collection string   `json:"collection"`
			Chapter    string   `json:"chapter"`
			Section    string   `json:"section"`
		}
		if err := json.Unmarshal(body, &rawItems); err != nil {
			return domain.SyncResult{}, domain.ErrUpstream("DATASET_DECODE_FAILED", "解析 JSON 数据集失败", false, err)
		}
		shardsLoaded++

		for i, it := range rawItems {
			title := strings.TrimSpace(it.Title)
			if title == "" {
				title = strings.TrimSpace(it.Rhythmic)
			}
			paras := it.Paragraphs
			if len(paras) == 0 && len(it.Content) > 0 {
				paras = it.Content
			}
			if title == "" && len(paras) == 0 {
				continue
			}
			col := strings.TrimSpace(it.Collection)
			if col == "" {
				parts := make([]string, 0, 2)
				if c := strings.TrimSpace(it.Chapter); c != "" {
					parts = append(parts, c)
				}
				if s := strings.TrimSpace(it.Section); s != "" {
					parts = append(parts, s)
				}
				col = strings.Join(parts, "·")
			}
			id := strings.TrimSpace(it.ID)
			if id == "" {
				id = fmt.Sprintf("%s-s%d-%d", dsVersion, shardIdx+1, i+1)
			}
			if seenIDs[id] {
				id = fmt.Sprintf("%s-%d", id, len(records)+1)
			}
			seenIDs[id] = true
			records = append(records, poetryRecord{
				ID:         id,
				Title:      title,
				Author:     strings.TrimSpace(it.Author),
				Paragraphs: paras,
				Collection: col,
			})
		}
	}

	newIdx := &poetryIndex{
		DatasetVersion: dsVersion,
		SyncedAt:       time.Now().UTC(),
		Items:          records,
	}
	if idxPath, err := p.indexPath(); err == nil {
		encoded, err := json.Marshal(newIdx)
		if err != nil {
			return domain.SyncResult{}, err
		}
		tmp := idxPath + ".tmp"
		if err := os.WriteFile(tmp, encoded, 0o600); err != nil {
			return domain.SyncResult{}, err
		}
		if err := os.Rename(tmp, idxPath); err != nil {
			_ = os.Remove(tmp)
			return domain.SyncResult{}, err
		}
	}

	p.mu.Lock()
	p.index = newIdx
	p.mu.Unlock()

	return domain.SyncResult{
		ProviderID:  p.cfg.ID,
		ItemCount:   len(records),
		Updated:     true,
		SyncedAt:    newIdx.SyncedAt,
		Description: fmt.Sprintf("数据集 (%s) 已同步 %d 个分片，共 %d 首", dsVersion, shardsLoaded, len(records)),
	}, nil
}

func (p *JSONDatasetProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	p.mu.RLock()
	idx := p.index
	p.mu.RUnlock()
	if idx == nil {
		if _, err := p.Sync(ctx); err != nil {
			return domain.SearchPage{}, err
		}
		p.mu.RLock()
		idx = p.index
		p.mu.RUnlock()
	}
	if idx == nil {
		return domain.SearchPage{Items: []domain.Resource{}}, nil
	}

	kw := strings.ToLower(strings.TrimSpace(query.Keyword))
	offset, _ := strconv.Atoi(cursor)
	if offset < 0 {
		offset = 0
	}
	limit := query.Limit
	if limit <= 0 || limit > 100 {
		limit = 20
	}

	var matched []domain.Resource
	for _, rec := range idx.Items {
		if kw != "" {
			haystack := strings.ToLower(rec.Title + " " + rec.Author + " " + rec.Collection + " " + strings.Join(rec.Paragraphs, " "))
			if !strings.Contains(haystack, kw) {
				continue
			}
		}
		matched = append(matched, p.toResource(rec, idx.DatasetVersion))
	}

	total := len(matched)
	if offset >= total {
		return domain.SearchPage{Items: []domain.Resource{}, Total: total}, nil
	}
	end := offset + limit
	nextCursor := ""
	if end < total {
		nextCursor = strconv.Itoa(end)
	} else {
		end = total
	}
	return domain.SearchPage{
		Items:      matched[offset:end],
		NextCursor: nextCursor,
		Total:      total,
	}, nil
}

func (p *JSONDatasetProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	p.mu.RLock()
	idx := p.index
	p.mu.RUnlock()
	if idx == nil {
		if _, err := p.Sync(ctx); err != nil {
			return domain.Resource{}, err
		}
		p.mu.RLock()
		idx = p.index
		p.mu.RUnlock()
	}
	for _, rec := range idx.Items {
		if rec.ID == externalID {
			return p.toResource(rec, idx.DatasetVersion), nil
		}
	}
	return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未在诗词数据集中找到该条目")
}

// FormatPoemText formats title, author, and paragraphs while strictly preserving line breaks.
func FormatPoemText(rec poetryRecord) string {
	var b strings.Builder
	b.WriteString(rec.Title)
	b.WriteByte('\n')
	if rec.Author != "" {
		b.WriteString("作者：")
		b.WriteString(rec.Author)
		b.WriteByte('\n')
	}
	b.WriteByte('\n')
	for i, line := range rec.Paragraphs {
		if i > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(line)
	}
	b.WriteByte('\n')
	return b.String()
}

func (p *JSONDatasetProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	p.mu.RLock()
	idx := p.index
	p.mu.RUnlock()
	if idx == nil {
		if _, err := p.Sync(ctx); err != nil {
			return domain.DownloadPlan{}, err
		}
		p.mu.RLock()
		idx = p.index
		p.mu.RUnlock()
	}
	for _, rec := range idx.Items {
		if rec.ID == externalID {
			text := FormatPoemText(rec)
			filename := security.SanitizeFilename(rec.Title + "_" + rec.Author + ".txt")
			return domain.DownloadPlan{
				Kind:         "inline-text",
				InlineText:   text,
				Filename:     filename,
				MIME:         "text/plain; charset=utf-8",
				Encoding:     "utf-8",
				ExpectedSize: int64(len(text)),
				MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
			}, nil
		}
	}
	return domain.DownloadPlan{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到诗词条目")
}

func (p *JSONDatasetProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	p.mu.RLock()
	hasIdx := p.index != nil && len(p.index.Items) > 0
	count := 0
	if p.index != nil {
		count = len(p.index.Items)
	}
	p.mu.RUnlock()
	if hasIdx {
		return domain.HealthStatus{
			Healthy:   true,
			Status:    "ok",
			Message:   fmt.Sprintf("数据集索引就绪（%d 首）", count),
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	res, err := p.Sync(ctx)
	if err != nil {
		return domain.HealthStatus{
			Healthy:   false,
			Status:    "error",
			Message:   err.Error(),
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	return domain.HealthStatus{
		Healthy:   true,
		Status:    "ok",
		Message:   res.Description,
		LatencyMs: time.Since(start).Milliseconds(),
		CheckedAt: time.Now().UTC(),
	}
}

func (p *JSONDatasetProvider) toResource(rec poetryRecord, version string) domain.Resource {
	text := FormatPoemText(rec)
	var authors []string
	if rec.Author != "" {
		authors = []string{rec.Author}
	}
	resType := "poetry"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}
	edition := version
	if rec.Collection != "" {
		edition = rec.Collection
	}
	return domain.Resource{
		ID:         MakeResourceID(p.cfg.ID, rec.ID),
		SourceID:   p.cfg.ID,
		ExternalID: rec.ID,
		Type:       resType,
		Title:      rec.Title,
		Authors:    authors,
		Language:   "zh",
		Edition:    edition,
		GroupKey:   MakeGroupKey(rec.Title, authors, edition),
		DetailURL:  p.cfg.Options["detailBaseUrl"],
		Formats: []domain.Format{
			{
				FormatID:     "txt-utf8",
				Label:        "TXT (UTF-8)",
				MIME:         "text/plain; charset=utf-8",
				Encoding:     "utf-8",
				Size:         int64(len(text)),
				Downloadable: true,
				Previewable:  true,
			},
		},
		RightsStatus: p.cfg.RightsStatus,
		License:      p.cfg.License,
		Capabilities: p.cfg.Capabilities,
		Metadata: map[string]string{
			"datasetVersion": version,
			"collection":     rec.Collection,
		},
	}
}
