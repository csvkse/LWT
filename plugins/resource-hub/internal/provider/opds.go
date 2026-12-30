package provider

import (
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

type opdsFeed struct {
	Entries []opdsEntry `xml:"entry"`
}

type opdsEntry struct {
	ID      string       `xml:"id"`
	Title   string       `xml:"title"`
	Summary string       `xml:"summary"`
	Authors []opdsAuthor `xml:"author"`
	Links   []opdsLink   `xml:"link"`
}

type opdsAuthor struct {
	Name string `xml:"name"`
}

type opdsLink struct {
	Rel  string `xml:"rel,attr"`
	Type string `xml:"type,attr"`
	Href string `xml:"href,attr"`
}

type opdsCachedItem struct {
	Resource   domain.Resource
	FormatURLs map[string]string
}

// OPDSProvider implements P1 OPDS Atom XML catalog search and acquisition resolution.
type OPDSProvider struct {
	cfg    domain.SourceConfig
	rc     RuntimeContext
	client *http.Client

	mu    sync.RWMutex
	cache map[string]opdsCachedItem
}

func NewOPDSProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	return &OPDSProvider{
		cfg:    cfg,
		rc:     rc,
		client: rc.NewHTTPClient(cfg),
		cache:  make(map[string]opdsCachedItem),
	}, nil
}

func (p *OPDSProvider) Info() domain.ProviderInfo {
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

func (p *OPDSProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, p.cfg.Path, p.cfg.Query, map[string]string{
		"keyword": strings.TrimSpace(query.Keyword),
		"page":    cursor,
	})
	if err != nil {
		return domain.SearchPage{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return domain.SearchPage{}, err
	}
	req.Header.Set("Accept", "application/atom+xml, application/xml")
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.1")

	resp, err := p.client.Do(req)
	if err != nil {
		return domain.SearchPage{}, domain.ErrUpstream("OPDS_FETCH_FAILED", "请求 OPDS 目录失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return domain.SearchPage{}, domain.ErrUpstream("OPDS_HTTP_ERROR", fmt.Sprintf("OPDS 返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, p.cfg.Limits.WithDefaults().MaxResponseBytes))
	if err != nil {
		return domain.SearchPage{}, err
	}

	var feed opdsFeed
	if err := xml.Unmarshal(body, &feed); err != nil {
		return domain.SearchPage{}, domain.ErrUpstream("OPDS_XML_DECODE_FAILED", "解析 OPDS XML 失败", false, err)
	}

	baseU, _ := url.Parse(reqURL)
	kw := strings.ToLower(strings.TrimSpace(query.Keyword))
	resType := "ebook"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}

	items := make([]domain.Resource, 0, len(feed.Entries))
	p.mu.Lock()
	for i, e := range feed.Entries {
		title := strings.TrimSpace(e.Title)
		if title == "" {
			continue
		}
		var authors []string
		for _, a := range e.Authors {
			if n := strings.TrimSpace(a.Name); n != "" {
				authors = append(authors, n)
			}
		}
		if kw != "" {
			hay := strings.ToLower(title + " " + strings.Join(authors, " ") + " " + e.Summary)
			if !strings.Contains(hay, kw) {
				continue
			}
		}

		extID := strings.TrimSpace(e.ID)
		if extID == "" {
			extID = fmt.Sprintf("opds-%d", i+1)
		}
		formats := make([]domain.Format, 0)
		urls := make(map[string]string)
		detailURL := ""

		for _, l := range e.Links {
			href := strings.TrimSpace(l.Href)
			if href == "" {
				continue
			}
			if baseU != nil {
				if ru, err := url.Parse(href); err == nil {
					href = baseU.ResolveReference(ru).String()
				}
			}
			if strings.Contains(l.Rel, "alternate") && detailURL == "" {
				detailURL = href
			}
			if strings.Contains(l.Rel, "acquisition") {
				lm := strings.ToLower(l.Type)
				fid := "bin"
				label := l.Type
				previewable := false
				switch {
				case strings.Contains(lm, "text/plain"):
					fid, label, previewable = "txt", "TXT", true
				case strings.Contains(lm, "epub"):
					fid, label = "epub", "EPUB"
				case strings.Contains(lm, "pdf"):
					fid, label = "pdf", "PDF"
				}
				if _, exists := urls[fid]; !exists {
					urls[fid] = href
					formats = append(formats, domain.Format{
						FormatID:     fid,
						Label:        label,
						MIME:         l.Type,
						Downloadable: true,
						Previewable:  previewable,
					})
				}
			}
		}

		res := domain.Resource{
			ID:           MakeResourceID(p.cfg.ID, extID),
			SourceID:     p.cfg.ID,
			ExternalID:   extID,
			Type:         resType,
			Title:        title,
			Authors:      authors,
			Language:     "zh",
			GroupKey:     MakeGroupKey(title, authors, ""),
			DetailURL:    detailURL,
			Formats:      formats,
			RightsStatus: p.cfg.RightsStatus,
			License:      p.cfg.License,
			Capabilities: p.cfg.Capabilities,
		}
		p.cache[extID] = opdsCachedItem{Resource: res, FormatURLs: urls}
		items = append(items, res)
	}
	p.mu.Unlock()

	return domain.SearchPage{Items: items, Total: len(items)}, nil
}

func (p *OPDSProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	p.mu.RLock()
	item, ok := p.cache[externalID]
	p.mu.RUnlock()
	if !ok {
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到 OPDS 条目")
	}
	return item.Resource, nil
}

func (p *OPDSProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	p.mu.RLock()
	item, ok := p.cache[externalID]
	p.mu.RUnlock()
	if !ok {
		return domain.DownloadPlan{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到 OPDS 条目")
	}
	targetURL := item.FormatURLs[formatID]
	chosenMIME := "application/octet-stream"
	if targetURL == "" && len(item.Resource.Formats) > 0 {
		formatID = item.Resource.Formats[0].FormatID
		chosenMIME = item.Resource.Formats[0].MIME
		targetURL = item.FormatURLs[formatID]
	} else {
		for _, f := range item.Resource.Formats {
			if f.FormatID == formatID {
				chosenMIME = f.MIME
				break
			}
		}
	}
	if targetURL == "" {
		return domain.DownloadPlan{}, domain.ErrNotFound("FORMAT_NOT_FOUND", "该 OPDS 条目无可下载格式")
	}
	policy := security.NetworkPolicy{
		AllowedHosts:          p.cfg.AllowedHosts,
		AllowHTTPForTest:      p.rc.AllowHTTPForTest,
		AllowPrivateIPForTest: p.rc.AllowPrivateIPForTest,
	}
	if _, err := security.ValidateURL(targetURL, policy); err != nil {
		return domain.DownloadPlan{}, err
	}
	ext := "." + formatID
	if formatID == "" || formatID == "bin" {
		ext = ".dat"
	}
	return domain.DownloadPlan{
		Kind:         "http",
		URL:          targetURL,
		AllowedHosts: p.cfg.AllowedHosts,
		Filename:     security.SanitizeFilename(item.Resource.Title + ext),
		MIME:         chosenMIME,
		MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
	}, nil
}

func (p *OPDSProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	_, err := p.Search(ctx, domain.SearchQuery{Keyword: ""}, "")
	if err != nil {
		return domain.HealthStatus{Healthy: false, Status: "error", Message: err.Error(), LatencyMs: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
	}
	return domain.HealthStatus{Healthy: true, Status: "ok", Message: "OPDS 目录可达", LatencyMs: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
}
