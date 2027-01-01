package provider

import (
	"context"
	"crypto/sha256"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
)

// Official references derive every download URL from a validated identifier.
type referenceSource struct {
	cfg     domain.SourceConfig
	client  *http.Client
	mu      sync.Mutex
	recent  map[string]domain.Resource
	expires time.Time
}

func newReference(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	return &referenceSource{cfg: cfg, client: rc.NewHTTPClient(cfg)}, nil
}
func (p *referenceSource) Info() domain.ProviderInfo { return sourceInfo(p.cfg) }

var rfcNumber = regexp.MustCompile(`(?i)^(?:RFC[ -]*)?([1-9][0-9]{0,5})$`)
var paperID = regexp.MustCompile(`^[0-9]{4}\.[0-9]{4,5}(v[1-9][0-9]*)?$`)
var atomID = regexp.MustCompile(`^https?://arxiv\.org/abs/([0-9]{4}\.[0-9]{4,5}v[1-9][0-9]*)$`)

func (p *referenceSource) read(ctx context.Context, path string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", strings.TrimRight(p.cfg.BaseURL, "/")+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "LWT-ResourceHub/1.0")
	resp, err := p.client.Do(req)
	if err != nil {
		return nil, domain.ErrUpstream("REFERENCE_REQUEST", "官方目录请求失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == 404 {
		return nil, nil
	}
	if resp.StatusCode == 429 {
		return nil, domain.NewError("REFERENCE_RATE_LIMIT", 429, true, "官方来源限流，请稍后重试", nil)
	}
	if resp.StatusCode != 200 {
		return nil, domain.ErrUpstream("REFERENCE_HTTP", fmt.Sprintf("官方目录 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}
	maxBytes := p.cfg.Limits.WithDefaults().MaxResponseBytes
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil || int64(len(b)) > maxBytes || len(b) == 0 {
		return nil, domain.ErrUpstream("REFERENCE_BODY", "官方目录响应无效", false, err)
	}
	return b, nil
}

func (p *referenceSource) item(id, title string) domain.Resource {
	c := p.cfg
	r := domain.Resource{ID: MakeResourceID(c.ID, id), SourceID: c.ID, ExternalID: id, Title: title, Type: c.ResourceTypes[0], RightsStatus: c.RightsStatus, License: c.License, Capabilities: c.Capabilities}
	f := domain.Format{Downloadable: true}
	if c.Adapter == "rfc-editor" {
		r.DetailURL = "https://www.rfc-editor.org/info/rfc" + id
		f.FormatID = "txt"
		f.Label = "TXT"
		f.MIME = "text/plain"
		f.Previewable = true
	} else {
		r.DetailURL = "https://arxiv.org/abs/" + id
		f.FormatID = "pdf"
		f.Label = "PDF"
		f.MIME = "application/pdf"
		r.Edition = id[strings.Index(id, "v"):]
	}
	r.Formats = []domain.Format{f}
	return r
}

func (p *referenceSource) Search(ctx context.Context, q domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	key := strings.TrimSpace(q.Keyword)
	page := domain.SearchPage{Items: []domain.Resource{}}
	if key == "" || cursor != "" {
		return page, nil
	}
	if p.cfg.Adapter == "rfc-editor" {
		m := rfcNumber.FindStringSubmatch(key)
		if m == nil || q.Format != "" && q.Format != "txt" {
			return page, nil
		}
		data, err := p.read(ctx, "/rfc/rfc"+m[1]+".txt")
		if err != nil || data == nil {
			return page, err
		}
		header := string(data[:min(len(data), 4096)])
		if !regexp.MustCompile(`(?i)(?:Request for Comments:|RFC)\s*`+m[1]+`\b`).MatchString(header) || strings.Contains(strings.ToLower(header), "<html") {
			return page, domain.ErrUpstream("INVALID_RFC", "返回内容与 RFC 编号不符", false, nil)
		}
		item := p.item(m[1], "RFC "+m[1])
		item.Formats[0].ChecksumAlgo = "sha256"
		item.Formats[0].Checksum = fmt.Sprintf("%x", sha256.Sum256(data))
		page.Items = append(page.Items, item)
	} else {
		if q.Format != "" && q.Format != "pdf" {
			return page, nil
		}
		key = strings.TrimPrefix(key, "arXiv:")
		params := url.Values{"max_results": {"20"}}
		exact := paperID.MatchString(key)
		if exact {
			params.Set("id_list", key)
		} else {
			params.Set("search_query", "all:"+key)
		}
		data, err := p.read(ctx, "/api/query?"+params.Encode())
		if err != nil || data == nil {
			return page, err
		}
		var feed struct {
			XMLName xml.Name `xml:"feed"`
			Entries []struct {
				ID        string   `xml:"id"`
				Title     string   `xml:"title"`
				Authors   []string `xml:"author>name"`
				Published string   `xml:"published"`
			} `xml:"entry"`
		}
		if err := xml.Unmarshal(data, &feed); err != nil {
			return page, domain.ErrUpstream("INVALID_ATOM", "无法解析论文目录", false, err)
		}
		for _, e := range feed.Entries {
			m := atomID.FindStringSubmatch(strings.TrimSpace(e.ID))
			if m == nil {
				continue
			}
			if exact && m[1] != key && strings.Split(m[1], "v")[0] != key {
				continue
			}
			r := p.item(m[1], strings.Join(strings.Fields(e.Title), " "))
			r.Authors = e.Authors
			r.Metadata = map[string]string{"published": e.Published}
			page.Items = append(page.Items, r)
		}
	}
	p.mu.Lock()
	if time.Now().After(p.expires) || len(p.recent) > 512 {
		p.recent = make(map[string]domain.Resource)
		p.expires = time.Now().Add(5 * time.Minute)
	}
	for _, item := range page.Items {
		p.recent[item.ExternalID] = item
	}
	p.mu.Unlock()
	page.Total = len(page.Items)
	return page, nil
}
func (p *referenceSource) Detail(ctx context.Context, id string) (domain.Resource, error) {
	if p.cfg.Adapter == "rfc-editor" {
		if m := rfcNumber.FindStringSubmatch(id); m == nil || m[1] != id {
			return domain.Resource{}, domain.ErrBadRequest("INVALID_ID", "RFC 编号无效")
		}
	} else if !paperID.MatchString(id) || !strings.Contains(id, "v") {
		return domain.Resource{}, domain.ErrBadRequest("INVALID_ID", "需要完整论文版本号")
	}
	p.mu.Lock()
	item, ok := p.recent[id]
	fresh := time.Now().Before(p.expires)
	p.mu.Unlock()
	if ok && fresh {
		return item, nil
	}
	page, err := p.Search(ctx, domain.SearchQuery{Keyword: id}, "")
	if err != nil {
		return domain.Resource{}, err
	}
	if len(page.Items) != 1 {
		return domain.Resource{}, domain.ErrNotFound("REFERENCE_MISSING", "官方目录未返回指定版本")
	}
	return page.Items[0], nil
}
func (p *referenceSource) Resolve(ctx context.Context, id, format string) (domain.DownloadPlan, error) {
	r, err := p.Detail(ctx, id)
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	f := r.Formats[0]
	if format != "" && format != f.FormatID {
		return domain.DownloadPlan{}, domain.ErrBadRequest("INVALID_FORMAT", "格式不匹配")
	}
	plan := domain.DownloadPlan{Kind: "http", AllowedHosts: p.cfg.AllowedHosts, MIME: f.MIME, MaxBytes: p.cfg.Limits.WithDefaults().MaxFileBytes}
	if p.cfg.Adapter == "rfc-editor" {
		plan.ExpectedSHA = f.Checksum
		plan.Filename = "rfc" + id + ".txt"
		plan.URL = strings.TrimRight(p.cfg.BaseURL, "/") + "/rfc/" + plan.Filename
	} else {
		plan.Filename = "arxiv-" + id + ".pdf"
		plan.URL = "https://arxiv.org/pdf/" + id
	}
	return plan, nil
}
func (p *referenceSource) HealthCheck(ctx context.Context) domain.HealthStatus {
	key := "9110"
	if p.cfg.Adapter == "arxiv" {
		key = "1706.03762v1"
	}
	start := time.Now()
	_, err := p.Detail(ctx, key)
	h := domain.HealthStatus{CheckedAt: time.Now().UTC(), LatencyMs: time.Since(start).Milliseconds(), Healthy: err == nil, Status: "ok"}
	if err != nil {
		h.Status = "error"
		h.Message = err.Error()
	}
	return h
}
