package provider

import (
	"context"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

// HTMLCSSProvider implements P1 restricted CSS-selector scraping with zero script execution.
// Supported selector rules in cfg.Options:
//   - itemTag / itemClass: container tag and class (e.g. "li" + "book-item", or "article" + "entry")
//   - linkClass: optional class on <a> tag for title & href
//   - authorClass: optional class on element containing author text
type HTMLCSSProvider struct {
	cfg    domain.SourceConfig
	rc     RuntimeContext
	client *http.Client

	mu    sync.RWMutex
	cache map[string]htmlCachedEntry
}

type htmlCachedEntry struct {
	Resource    domain.Resource
	DownloadURL string
}

func NewHTMLCSSProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	return &HTMLCSSProvider{
		cfg:    cfg,
		rc:     rc,
		client: rc.NewHTTPClient(cfg),
		cache:  make(map[string]htmlCachedEntry),
	}, nil
}

func (p *HTMLCSSProvider) Info() domain.ProviderInfo {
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

var (
	anchorRe     = regexp.MustCompile(`(?is)<a\b([^>]*)>(.*?)</a>`)
	hrefAttrRe   = regexp.MustCompile(`(?i)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	classAttrRe  = regexp.MustCompile(`(?i)\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	stripTagsRe  = regexp.MustCompile(`(?is)<[^>]+>`)
	scriptStyleRe = regexp.MustCompile(`(?is)<(script|style)\b[^>]*>.*?</(script|style)>`)
)

func (p *HTMLCSSProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	vars := map[string]string{
		"keyword": strings.TrimSpace(query.Keyword),
		"page":    cursor,
	}
	reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, p.cfg.Path, p.cfg.Query, vars)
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
		return domain.SearchPage{}, domain.ErrUpstream("HTML_FETCH_FAILED", "抓取 HTML 目录页失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return domain.SearchPage{}, domain.ErrUpstream("HTML_HTTP_ERROR", fmt.Sprintf("HTML 页面返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}
	limits := p.cfg.Limits.WithDefaults()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limits.MaxResponseBytes+1))
	if err != nil {
		return domain.SearchPage{}, err
	}
	if int64(len(raw)) > limits.MaxResponseBytes {
		return domain.SearchPage{}, domain.ErrUpstream("RESPONSE_TOO_LARGE", "HTML 响应超出大小限制", false, nil)
	}

	cleaned := scriptStyleRe.ReplaceAllString(string(raw), "")
	baseU, _ := url.Parse(reqURL)
	items := p.extractItems(cleaned, baseU, strings.ToLower(strings.TrimSpace(query.Keyword)))

	return domain.SearchPage{Items: items, Total: len(items)}, nil
}

func (p *HTMLCSSProvider) extractItems(doc string, baseU *url.URL, kw string) []domain.Resource {
	itemTag := strings.TrimSpace(p.cfg.Options["itemTag"])
	if itemTag == "" {
		itemTag = "li"
	}
	itemClass := strings.TrimSpace(p.cfg.Options["itemClass"])
	authorClass := strings.TrimSpace(p.cfg.Options["authorClass"])
	linkClass := strings.TrimSpace(p.cfg.Options["linkClass"])

	blockRe := regexp.MustCompile(fmt.Sprintf(`(?is)<%s\b([^>]*)>(.*?)</%s>`, regexp.QuoteMeta(itemTag), regexp.QuoteMeta(itemTag)))
	blocks := blockRe.FindAllStringSubmatch(doc, -1)

	resType := "ebook"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}

	var results []domain.Resource
	p.mu.Lock()
	defer p.mu.Unlock()
	for idx, blk := range blocks {
		attrs, inner := blk[1], blk[2]
		if itemClass != "" && !hasCSSClass(attrs, itemClass) {
			continue
		}
		aMatches := anchorRe.FindAllStringSubmatch(inner, -1)
		var title, href string
		for _, am := range aMatches {
			if linkClass != "" && !hasCSSClass(am[1], linkClass) {
				continue
			}
			title = cleanHTMLText(am[2])
			href = extractAttr(am[1], hrefAttrRe)
			if title != "" && href != "" {
				break
			}
		}
		if title == "" || href == "" {
			continue
		}
		author := ""
		if authorClass != "" {
			aRe := regexp.MustCompile(fmt.Sprintf(`(?is)<[a-z0-9]+\b[^>]*class\s*=\s*["'][^"']*\b%s\b[^"']*["'][^>]*>(.*?)</[a-z0-9]+>`, regexp.QuoteMeta(authorClass)))
			if m := aRe.FindStringSubmatch(inner); len(m) > 1 {
				author = cleanHTMLText(m[1])
			}
		}
		if kw != "" && !strings.Contains(strings.ToLower(title+" "+author), kw) {
			continue
		}

		resolvedURL := href
		if baseU != nil {
			if relU, err := url.Parse(href); err == nil {
				resolvedURL = baseU.ResolveReference(relU).String()
			}
		}
		extID := fmt.Sprintf("html-%d-%s", idx+1, security.SanitizeFilename(title))
		var authors []string
		if author != "" {
			authors = []string{author}
		}
		res := domain.Resource{
			ID:         MakeResourceID(p.cfg.ID, extID),
			SourceID:   p.cfg.ID,
			ExternalID: extID,
			Type:       resType,
			Title:      title,
			Authors:    authors,
			Language:   "zh",
			GroupKey:   MakeGroupKey(title, authors, ""),
			DetailURL:  resolvedURL,
			Formats: []domain.Format{
				{
					FormatID:     "txt",
					Label:        "TXT / 网页",
					MIME:         "text/plain",
					Downloadable: true,
					Previewable:  true,
				},
			},
			RightsStatus: p.cfg.RightsStatus,
			License:      p.cfg.License,
			Capabilities: p.cfg.Capabilities,
		}
		p.cache[extID] = htmlCachedEntry{Resource: res, DownloadURL: resolvedURL}
		results = append(results, res)
	}
	return results
}

func (p *HTMLCSSProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	p.mu.RLock()
	item, ok := p.cache[externalID]
	p.mu.RUnlock()
	if !ok {
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未在 HTML 缓存中找到该条目")
	}
	return item.Resource, nil
}

func (p *HTMLCSSProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	p.mu.RLock()
	item, ok := p.cache[externalID]
	p.mu.RUnlock()
	if !ok {
		return domain.DownloadPlan{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到该 HTML 条目")
	}
	policy := security.NetworkPolicy{
		AllowedHosts:          p.cfg.AllowedHosts,
		AllowHTTPForTest:      p.rc.AllowHTTPForTest,
		AllowPrivateIPForTest: p.rc.AllowPrivateIPForTest,
	}
	if _, err := security.ValidateURL(item.DownloadURL, policy); err != nil {
		return domain.DownloadPlan{}, err
	}
	return domain.DownloadPlan{
		Kind:         "http",
		URL:          item.DownloadURL,
		AllowedHosts: p.cfg.AllowedHosts,
		Filename:     security.SanitizeFilename(item.Resource.Title + ".txt"),
		MIME:         "text/plain",
		MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
	}, nil
}

func (p *HTMLCSSProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	_, err := p.Search(ctx, domain.SearchQuery{Keyword: ""}, "")
	if err != nil {
		return domain.HealthStatus{Healthy: false, Status: "error", Message: err.Error(), LatencyMs: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
	}
	return domain.HealthStatus{Healthy: true, Status: "ok", Message: "HTML 来源可达", LatencyMs: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
}

func hasCSSClass(attrs, className string) bool {
	m := classAttrRe.FindStringSubmatch(attrs)
	if len(m) == 0 {
		return false
	}
	val := m[1]
	if val == "" {
		val = m[2]
	}
	for _, tok := range strings.Fields(val) {
		if tok == className {
			return true
		}
	}
	return false
}

func extractAttr(attrs string, re *regexp.Regexp) string {
	m := re.FindStringSubmatch(attrs)
	for i := 1; i < len(m); i++ {
		if m[i] != "" {
			return html.UnescapeString(strings.TrimSpace(m[i]))
		}
	}
	return ""
}

func cleanHTMLText(s string) string {
	s = stripTagsRe.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	return strings.Join(strings.Fields(s), " ")
}
