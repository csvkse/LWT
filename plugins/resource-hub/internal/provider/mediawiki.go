package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

// MediaWikiProvider implements P1 MediaWiki Action API search and plaintext extract resolution.
type MediaWikiProvider struct {
	cfg    domain.SourceConfig
	rc     RuntimeContext
	client *http.Client

	mu    sync.RWMutex
	cache map[string]domain.Resource
}

func NewMediaWikiProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	return &MediaWikiProvider{
		cfg:    cfg,
		rc:     rc,
		client: rc.NewHTTPClient(cfg),
		cache:  make(map[string]domain.Resource),
	}, nil
}

func (p *MediaWikiProvider) Info() domain.ProviderInfo {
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

func (p *MediaWikiProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	qMap := map[string]string{
		"action":   "query",
		"list":     "search",
		"format":   "json",
		"srsearch": "{{keyword}}",
	}
	if cursor != "" {
		qMap["sroffset"] = cursor
	}
	apiPath := p.cfg.Path
	if apiPath == "" {
		apiPath = "/w/api.php"
	}
	reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, apiPath, qMap, map[string]string{"keyword": strings.TrimSpace(query.Keyword)})
	if err != nil {
		return domain.SearchPage{}, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return domain.SearchPage{}, err
	}
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.1")
	resp, err := p.client.Do(req)
	if err != nil {
		return domain.SearchPage{}, domain.ErrUpstream("MEDIAWIKI_FETCH_FAILED", "请求 MediaWiki API 失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return domain.SearchPage{}, domain.ErrUpstream("MEDIAWIKI_HTTP_ERROR", fmt.Sprintf("MediaWiki 返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, p.cfg.Limits.WithDefaults().MaxResponseBytes))
	if err != nil {
		return domain.SearchPage{}, err
	}

	var payload struct {
		Continue struct {
			SrOffset int `json:"sroffset"`
		} `json:"continue"`
		Query struct {
			Search []struct {
				PageID  int64  `json:"pageid"`
				Title   string `json:"title"`
				Snippet string `json:"snippet"`
			} `json:"search"`
		} `json:"query"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return domain.SearchPage{}, domain.ErrUpstream("MEDIAWIKI_DECODE_FAILED", "解析 MediaWiki 响应失败", false, err)
	}

	resType := "document"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}

	items := make([]domain.Resource, 0, len(payload.Query.Search))
	p.mu.Lock()
	for _, s := range payload.Query.Search {
		extID := strconv.FormatInt(s.PageID, 10)
		detailURL := strings.TrimRight(p.cfg.BaseURL, "/") + "/wiki/" + encodeURLPathSegments(strings.ReplaceAll(s.Title, " ", "_"))
		res := domain.Resource{
			ID:         MakeResourceID(p.cfg.ID, extID),
			SourceID:   p.cfg.ID,
			ExternalID: extID,
			Type:       resType,
			Title:      s.Title,
			Authors:    []string{},
			Language:   "zh",
			GroupKey:   MakeGroupKey(s.Title, nil, ""),
			DetailURL:  detailURL,
			Formats: []domain.Format{
				{
					FormatID:     "txt-utf8",
					Label:        "TXT 纯文本摘录",
					MIME:         "text/plain; charset=utf-8",
					Encoding:     "utf-8",
					Downloadable: true,
					Previewable:  true,
				},
			},
			RightsStatus: p.cfg.RightsStatus,
			License:      p.cfg.License,
			Capabilities: p.cfg.Capabilities,
			Metadata: map[string]string{
				"snippet": cleanHTMLText(s.Snippet),
			},
		}
		p.cache[extID] = res
		items = append(items, res)
	}
	p.mu.Unlock()

	nextCursor := ""
	if payload.Continue.SrOffset > 0 {
		nextCursor = strconv.Itoa(payload.Continue.SrOffset)
	}
	return domain.SearchPage{Items: items, NextCursor: nextCursor, Total: len(items)}, nil
}

func (p *MediaWikiProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	p.mu.RLock()
	res, ok := p.cache[externalID]
	p.mu.RUnlock()
	if !ok {
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到 MediaWiki 条目")
	}
	return res, nil
}

func (p *MediaWikiProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	apiPath := p.cfg.Path
	if apiPath == "" {
		apiPath = "/w/api.php"
	}
	reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, apiPath, map[string]string{
		"action":      "query",
		"prop":        "extracts",
		"explaintext": "1",
		"pageids":     externalID,
		"format":      "json",
	}, nil)
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return domain.DownloadPlan{}, domain.ErrUpstream("MEDIAWIKI_EXTRACT_FAILED", "获取 MediaWiki 正文失败", true, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, p.cfg.Limits.WithDefaults().MaxResponseBytes))
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	var payload struct {
		Query struct {
			Pages map[string]struct {
				Title   string `json:"title"`
				Extract string `json:"extract"`
			} `json:"pages"`
		} `json:"query"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return domain.DownloadPlan{}, err
	}
	pg, ok := payload.Query.Pages[externalID]
	if !ok {
		return domain.DownloadPlan{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "MediaWiki 页面不存在")
	}
	text := pg.Title + "\n\n" + pg.Extract + "\n"
	return domain.DownloadPlan{
		Kind:         "inline-text",
		InlineText:   text,
		Filename:     security.SanitizeFilename(pg.Title + ".txt"),
		MIME:         "text/plain; charset=utf-8",
		Encoding:     "utf-8",
		ExpectedSize: int64(len(text)),
		MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
	}, nil
}

func (p *MediaWikiProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	_, err := p.Search(ctx, domain.SearchQuery{Keyword: "test"}, "")
	if err != nil {
		return domain.HealthStatus{Healthy: false, Status: "error", Message: err.Error(), LatencyMs: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
	}
	return domain.HealthStatus{Healthy: true, Status: "ok", Message: "MediaWiki API 可达", LatencyMs: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
}
