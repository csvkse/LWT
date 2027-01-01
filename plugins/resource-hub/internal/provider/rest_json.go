package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

type restCachedItem struct {
	Resource   domain.Resource
	FormatURLs map[string]string
}

type RestJSONProvider struct {
	cfg    domain.SourceConfig
	rc     RuntimeContext
	client *http.Client

	catalogMu sync.Mutex
	mu        sync.RWMutex
	cache     map[string]restCachedItem
}

func NewRestJSONProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	return &RestJSONProvider{
		cfg:    cfg,
		rc:     rc,
		client: rc.NewHTTPClient(cfg),
		cache:  make(map[string]restCachedItem),
	}, nil
}

func (p *RestJSONProvider) Info() domain.ProviderInfo {
	return sourceInfo(p.cfg)
}
func sourceInfo(cfg domain.SourceConfig) domain.ProviderInfo {
	return domain.ProviderInfo{
		ID:            cfg.ID,
		Name:          cfg.Name,
		Description:   cfg.Description,
		Adapter:       cfg.Adapter,
		Enabled:       cfg.Enabled,
		Builtin:       cfg.Builtin,
		ResourceTypes: cfg.ResourceTypes,
		Capabilities:  cfg.Capabilities,
		RightsStatus:  cfg.RightsStatus,
		License:       cfg.License,
		Limits:        cfg.Limits.WithDefaults(),
		AllowedHosts:  cfg.AllowedHosts,
	}
}

func (p *RestJSONProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	if p.cfg.Options["catalog"] == "pg-csv" {
		return p.catalog(ctx, query, "")
	}
	page := cursor
	if page == "" {
		page = "1"
	}
	vars := map[string]string{
		"keyword":  strings.TrimSpace(query.Keyword),
		"page":     page,
		"cursor":   cursor,
		"language": query.Language,
	}
	reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, p.cfg.Path, p.cfg.Query, vars)
	if err != nil {
		return domain.SearchPage{}, domain.ErrBadRequest("INVALID_SOURCE_URL", err.Error())
	}

	limits := p.cfg.Limits.WithDefaults()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return domain.SearchPage{}, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.1")
	for k, v := range p.cfg.Headers {
		req.Header.Set(k, v)
	}

	resp, err := p.client.Do(req)
	if err != nil {
		return domain.SearchPage{}, domain.ErrUpstream("REST_FETCH_FAILED", "请求远端 JSON 接口失败", true, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == 429 {
		return domain.SearchPage{}, domain.NewError("REST_RATE_LIMIT", 429, true, "目录请求限流，请稍后重试", nil)
	}
	if resp.StatusCode != http.StatusOK {
		return domain.SearchPage{}, domain.ErrUpstream("REST_HTTP_ERROR",
			fmt.Sprintf("远端接口返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, limits.MaxResponseBytes+1))
	if err != nil {
		return domain.SearchPage{}, domain.ErrUpstream("REST_READ_FAILED", "读取远端响应失败", true, err)
	}
	if int64(len(body)) > limits.MaxResponseBytes {
		return domain.SearchPage{}, domain.ErrUpstream("RESPONSE_TOO_LARGE", "远端响应超过大小限制", false, nil)
	}

	var doc any
	if err := json.Unmarshal(body, &doc); err != nil {
		return domain.SearchPage{}, domain.ErrUpstream("REST_JSON_DECODE_FAILED", "解析远端 JSON 失败", false, err)
	}

	itemsPath := p.cfg.ItemsPath
	if itemsPath == "" {
		itemsPath = "$.results[*]"
	}
	rawItems, ok := EvalJSONPath(doc, itemsPath)
	arr, isList := rawItems.([]any)
	if !ok || !isList {
		return domain.SearchPage{}, domain.ErrUpstream("INVALID_RESULTS_PATH", "未识别结果数组，请检查 itemsPath 和上游结构", false, nil)
	}

	resType := "ebook"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}

	results := make([]domain.Resource, 0, len(arr))
	pending := make(map[string]restCachedItem)
	for i, entry := range arr {
		item, urls, valid := p.mapItem(entry, resType)
		if !valid {
			continue
		}
		if err := validateFields(p.rc.fields, item, i+1); err != nil {
			return domain.SearchPage{}, err
		}
		if p.cfg.Options["localFilter"] == "title" && query.Keyword != "" && !strings.Contains(strings.ToLower(item.Title+" "+item.ExternalID), strings.ToLower(query.Keyword)) {
			continue
		}
		if p.cfg.Options["article"] == "gov-cn" && query.Type == "law" && !legalTitle.MatchString(item.Title) {
			continue
		}
		if query.Language != "" && item.Language != "" && !strings.EqualFold(item.Language, query.Language) {
			continue
		}
		if query.Format != "" && !resourceHasFormat(item, query.Format) {
			continue
		}
		pending[item.ExternalID] = restCachedItem{Resource: item, FormatURLs: urls}
		results = append(results, item)
	}
	p.mu.Lock()
	for id, v := range pending {
		p.cache[id] = v
	}
	p.mu.Unlock()

	nextCursor := ""
	if m, ok := doc.(map[string]any); ok {
		nxt := m["next"]
		if nxt == nil {
			nxt = m["next_page_url"]
		}
		if nxt != nil && jsonString(nxt) != "" {
			if pNum, err := strconv.Atoi(page); err == nil {
				nextCursor = strconv.Itoa(pNum + 1)
			}
		}
	}

	return domain.SearchPage{
		Items:      results,
		NextCursor: nextCursor,
		Total:      len(results),
	}, nil
}

func (p *RestJSONProvider) mapItem(entry any, defaultType string) (domain.Resource, map[string]string, bool) {
	extPath := p.cfg.Mapping["externalId"]
	if extPath == "" {
		extPath = "$.id"
	}
	titlePath := p.cfg.Mapping["title"]
	if titlePath == "" {
		titlePath = "$.title"
	}
	authorPath := p.cfg.Mapping["author"]
	if authorPath == "" {
		authorPath = "$.authors[0].name"
	}
	langPath := p.cfg.Mapping["language"]
	if langPath == "" {
		langPath = "$.languages[0]"
	}
	formatsPath := p.cfg.Mapping["formats"]
	if formatsPath == "" {
		formatsPath = "$.formats"
	}

	extVal, ok := EvalJSONPath(entry, extPath)
	if !ok {
		return domain.Resource{}, nil, false
	}
	extID := jsonString(extVal)
	if extID == "" {
		return domain.Resource{}, nil, false
	}

	titleVal, _ := EvalJSONPath(entry, titlePath)
	title := jsonString(titleVal)
	if title == "" {
		title = extID
	}

	var authors []string
	if aVal, ok := EvalJSONPath(entry, authorPath); ok {
		if s := jsonString(aVal); s != "" {
			authors = append(authors, s)
		}
	}
	lang := ""
	if lVal, ok := EvalJSONPath(entry, langPath); ok {
		lang = jsonString(lVal)
	}

	formats, urls := p.extractFormats(entry, formatsPath)
	if path := p.cfg.Mapping["pdfUrl"]; path != "" {
		if v, ok := EvalJSONPath(entry, path); ok {
			if _, err := security.ValidateURL(jsonString(v), security.NetworkPolicy{AllowedHosts: p.cfg.AllowedHosts}); err == nil {
				formats = []domain.Format{{FormatID: "pdf", MIME: "application/pdf", Label: "PDF", Downloadable: true}}
				urls = map[string]string{"pdf": jsonString(v)}
			}
		}
	}
	if len(p.cfg.Capabilities) > 0 && !slices.Contains(p.cfg.Capabilities, domain.CapDownload) || p.cfg.RightsStatus == domain.RightsUnknown {
		formats = nil
		urls = nil
	}
	detailURL := ""
	if path := p.cfg.Mapping["detailUrl"]; path != "" {
		if v, ok := EvalJSONPath(entry, path); ok {
			if _, err := security.ValidateURL(jsonString(v), security.NetworkPolicy{AllowedHosts: p.cfg.AllowedHosts}); err == nil {
				detailURL = jsonString(v)
			}
		}
	}
	metadata := map[string]string{}
	for k, path := range p.cfg.Mapping {
		if field, ok := strings.CutPrefix(k, "metadata."); ok && field != "" {
			if v, ok := EvalJSONPath(entry, path); ok {
				metadata[field] = jsonString(v)
			}
		}
	}
	if tmpl := p.cfg.Options["detailUrlTemplate"]; tmpl != "" {
		candidate := strings.ReplaceAll(tmpl, "{{externalId}}", extID)
		if _, err := security.ValidateURL(candidate, security.NetworkPolicy{AllowedHosts: p.cfg.AllowedHosts}); err == nil {
			detailURL = candidate
		}
	}

	if p.cfg.Options["article"] == "gov-cn" && strings.HasPrefix(detailURL, "https://www.gov.cn/zhengce/") && p.cfg.RightsStatus == domain.RightsOpenAccess && slices.Contains(p.cfg.Capabilities, domain.CapDownload) {
		formats = []domain.Format{{FormatID: "txt", MIME: "text/plain", Label: "正文 TXT", Downloadable: true, Previewable: true}}
	}
	res := domain.Resource{
		ID:           MakeResourceID(p.cfg.ID, extID),
		SourceID:     p.cfg.ID,
		ExternalID:   extID,
		Type:         defaultType,
		Metadata:     metadata,
		Title:        title,
		Authors:      authors,
		Language:     lang,
		GroupKey:     MakeGroupKey(title, authors, ""),
		DetailURL:    detailURL,
		Formats:      formats,
		RightsStatus: p.cfg.RightsStatus,
		License:      p.cfg.License,
		Capabilities: p.cfg.Capabilities,
	}
	return res, urls, true
}

func (p *RestJSONProvider) extractFormats(entry any, formatsPath string) ([]domain.Format, map[string]string) {
	urls := make(map[string]string)
	rawFmt, ok := EvalJSONPath(entry, formatsPath)
	if !ok {
		return nil, urls
	}
	m, ok := rawFmt.(map[string]any)
	if !ok {
		return nil, urls
	}

	type candidate struct {
		format   domain.Format
		url      string
		priority int
	}
	var cands []candidate
	for mimeKey, v := range m {
		targetURL := jsonString(v)
		if targetURL == "" {
			continue
		}
		lm := strings.ToLower(mimeKey)
		var fid, label, enc string
		prio := 50
		previewable := false
		switch {
		case strings.Contains(lm, "text/plain") && strings.Contains(lm, "utf-8"):
			fid, label, enc, prio, previewable = "txt-utf8", "TXT (UTF-8)", "utf-8", 1, true
		case strings.Contains(lm, "text/plain") && strings.Contains(lm, "us-ascii"):
			fid, label, enc, prio, previewable = "txt-ascii", "TXT (ASCII)", "utf-8", 2, true
		case strings.HasPrefix(lm, "text/plain"):
			fid, label, prio, previewable = "txt", "TXT", 3, true
		case strings.Contains(lm, "application/epub+zip"):
			fid, label, prio = "epub", "EPUB", 10
		case strings.Contains(lm, "application/pdf"):
			fid, label, prio = "pdf", "PDF", 15
		case strings.HasPrefix(lm, "text/html"):
			fid, label, prio, previewable = "html", "HTML", 20, true
		default:
			continue
		}
		// Avoid duplicate format IDs; keep highest priority URL for that formatId.
		if _, exists := urls[fid]; exists {
			continue
		}
		urls[fid] = targetURL
		cands = append(cands, candidate{
			format: domain.Format{
				FormatID:     fid,
				Label:        label,
				MIME:         mimeKey,
				Encoding:     enc,
				Downloadable: true,
				Previewable:  previewable,
			},
			url:      targetURL,
			priority: prio,
		})
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].priority != cands[j].priority {
			return cands[i].priority < cands[j].priority
		}
		return cands[i].format.FormatID < cands[j].format.FormatID
	})

	out := make([]domain.Format, 0, len(cands))
	for _, c := range cands {
		out = append(out, c.format)
	}
	return out, urls
}

func (p *RestJSONProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	p.mu.RLock()
	cached, ok := p.cache[externalID]
	p.mu.RUnlock()
	if ok {
		return cached.Resource, nil
	}
	if p.cfg.Options["catalog"] == "pg-csv" {
		page, err := p.catalog(ctx, domain.SearchQuery{}, externalID)
		if err != nil {
			return domain.Resource{}, err
		}
		if len(page.Items) > 0 {
			return page.Items[0], nil
		}
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到书目")
	}
	if p.cfg.Options["localFilter"] == "title" {
		page, err := p.Search(ctx, domain.SearchQuery{Keyword: externalID}, "")
		if err != nil {
			return domain.Resource{}, err
		}
		for _, r := range page.Items {
			if r.ExternalID == externalID {
				return r, nil
			}
		}
		return domain.Resource{}, domain.ErrNotFound("NOT_IN_CATALOG", "当前目录未找到该条目")
	}
	if p.cfg.ID == "federal-register" {
		if !federalID.MatchString(externalID) {
			return domain.Resource{}, domain.ErrBadRequest("INVALID_DOCUMENT_NUMBER", "无效公报编号")
		}
	}
	// Fallback: fetch single item from baseUrl + path + externalID.
	detailPath := strings.TrimRight(p.cfg.Path, "/") + "/" + externalID
	if p.cfg.ID == "federal-register" {
		detailPath = "/api/v1/documents/" + externalID + ".json"
	}
	reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, detailPath, nil, nil)
	if err != nil {
		return domain.Resource{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return domain.Resource{}, err
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return domain.Resource{}, domain.ErrUpstream("REST_DETAIL_FAILED", "获取资源详情失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到资源详情")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, p.cfg.Limits.WithDefaults().MaxResponseBytes))
	if err != nil {
		return domain.Resource{}, err
	}
	var entry any
	if err := json.Unmarshal(body, &entry); err != nil {
		return domain.Resource{}, err
	}
	resType := "ebook"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}
	item, urls, valid := p.mapItem(entry, resType)
	if err := validateFields(p.rc.fields, item, 1); err != nil {
		return domain.Resource{}, err
	}
	if !valid || item.ExternalID != externalID {
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "无法解析资源详情")
	}
	p.mu.Lock()
	p.cache[externalID] = restCachedItem{Resource: item, FormatURLs: urls}
	p.mu.Unlock()
	return item, nil
}

func (p *RestJSONProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	if _, err := p.Detail(ctx, externalID); err != nil {
		return domain.DownloadPlan{}, err
	}
	p.mu.RLock()
	cached := p.cache[externalID]
	p.mu.RUnlock()

	if p.cfg.Options["article"] == "gov-cn" && (formatID == "" || formatID == "txt") && len(cached.Resource.Formats) > 0 {
		return p.policyText(ctx, cached.Resource)
	}
	var chosenFmt domain.Format
	var targetURL string
	if formatID != "" {
		if u, ok := cached.FormatURLs[formatID]; ok {
			targetURL = u
			for _, f := range cached.Resource.Formats {
				if f.FormatID == formatID {
					chosenFmt = f
					break
				}
			}
		}
	}
	if formatID == "" && len(cached.Resource.Formats) > 0 {
		chosenFmt = cached.Resource.Formats[0]
		targetURL = cached.FormatURLs[chosenFmt.FormatID]
	}
	if targetURL == "" {
		return domain.DownloadPlan{}, domain.ErrNotFound("FORMAT_NOT_FOUND", "所选格式不可下载")
	}

	policy := security.NetworkPolicy{
		AllowedHosts:          p.cfg.AllowedHosts,
		AllowHTTPForTest:      p.rc.AllowHTTPForTest,
		AllowPrivateIPForTest: p.rc.AllowPrivateIPForTest,
	}
	if _, err := security.ValidateURL(targetURL, policy); err != nil {
		return domain.DownloadPlan{}, err
	}

	ext := ".txt"
	if strings.Contains(strings.ToLower(chosenFmt.MIME), "epub") {
		ext = ".epub"
	} else if strings.Contains(strings.ToLower(chosenFmt.MIME), "pdf") {
		ext = ".pdf"
	} else if strings.Contains(strings.ToLower(chosenFmt.MIME), "html") {
		ext = ".html"
	}
	filename := security.SanitizeFilename(cached.Resource.Title + ext)
	return domain.DownloadPlan{
		Kind:         "http",
		URL:          targetURL,
		AllowedHosts: p.cfg.AllowedHosts,
		Filename:     filename,
		MIME:         chosenFmt.MIME,
		Encoding:     chosenFmt.Encoding,
		MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
	}, nil
}

func (p *RestJSONProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	_, err := p.Search(ctx, domain.SearchQuery{Keyword: "software", Limit: 1}, "1")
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
		Message:   "REST JSON 来源可达",
		LatencyMs: time.Since(start).Milliseconds(),
		CheckedAt: time.Now().UTC(),
	}
}

func resourceHasFormat(res domain.Resource, formatFilter string) bool {
	f := strings.ToLower(strings.TrimSpace(formatFilter))
	for _, fmtItem := range res.Formats {
		if strings.Contains(strings.ToLower(fmtItem.FormatID), f) || strings.Contains(strings.ToLower(fmtItem.MIME), f) {
			return true
		}
	}
	return false
}
