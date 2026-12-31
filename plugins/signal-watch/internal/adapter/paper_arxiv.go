package adapter

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/netsec"
)

type paperArxivConfig struct {
	Endpoint       string   `json:"endpoint"` // default https://export.arxiv.org/api/query
	Categories     []string `json:"categories"`
	Keywords       []string `json:"keywords"`
	SortBy         string   `json:"sortBy"`
	MaxResults     int      `json:"maxResults"`
	TrackRevisions bool     `json:"trackRevisions"`
}

type PaperArxivAdapter struct {
	limiter *DomainRateLimiter
}

func NewPaperArxivAdapter(lim *DomainRateLimiter) *PaperArxivAdapter {
	return &PaperArxivAdapter{limiter: lim}
}

func (a *PaperArxivAdapter) Type() string { return "paper_arxiv" }

func (a *PaperArxivAdapter) Capabilities() AdapterCapabilities {
	return AdapterCapabilities{SupportsBackfill: true, MaxItemsPerRun: 200}
}

func (a *PaperArxivAdapter) ValidateConfig(raw json.RawMessage, netCfg model.NetworkConfig) error {
	var cfg paperArxivConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("paper_arxiv config: %w", err)
	}
	if len(cfg.Categories) == 0 && len(cfg.Keywords) == 0 {
		return fmt.Errorf("paper_arxiv: at least one category or keyword is required")
	}
	ep := firstStr(cfg.Endpoint, "https://export.arxiv.org/api/query")
	return netsec.ValidateNetworkConfig(ep, netCfg)
}

var arxivIDRe = regexp.MustCompile(`(\d{4}\.\d{4,5})(v\d+)?`)

func (a *PaperArxivAdapter) Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error) {
	start := time.Now()
	var cfg paperArxivConfig
	if err := json.Unmarshal(req.Source.Config, &cfg); err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	ep := firstStr(cfg.Endpoint, "https://export.arxiv.org/api/query")
	minInt := time.Duration(req.Source.Politeness.MinIntervalSec) * time.Second
	if minInt < 3*time.Second {
		minInt = 3 * time.Second
	}
	if err := a.limiter.Wait(ctx, ep, minInt); err != nil {
		return nil, err
	}
	client, err := getClient(req)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}

	var parts []string
	if len(cfg.Categories) > 0 {
		var cats []string
		for _, c := range cfg.Categories {
			cats = append(cats, "cat:"+c)
		}
		parts = append(parts, "("+strings.Join(cats, " OR ")+")")
	}
	if len(cfg.Keywords) > 0 {
		var kws []string
		for _, k := range cfg.Keywords {
			kws = append(kws, "all:"+k)
		}
		parts = append(parts, "("+strings.Join(kws, " OR ")+")")
	}
	maxRes := cfg.MaxResults
	if maxRes <= 0 || maxRes > 200 {
		maxRes = 50
	}
	if req.DryRun && maxRes > 5 {
		maxRes = 5
	}
	sortBy := firstStr(cfg.SortBy, "lastUpdatedDate")

	q := url.Values{}
	q.Set("search_query", strings.Join(parts, " AND "))
	q.Set("sortBy", sortBy)
	q.Set("sortOrder", "descending")
	q.Set("max_results", strconv.Itoa(maxRes))

	hreq, _ := http.NewRequestWithContext(ctx, http.MethodGet, ep+"?"+q.Encode(), nil)
	hreq.Header.Set("User-Agent", "LWT-SignalWatch/0.1")
	resp, err := client.Do(hreq)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests {
		return nil, &AdapterError{Code: ErrCodeRateLimited, Message: "arXiv 429", RetryAfterSec: 30}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}
	body, err := netsec.ReadBoundedBody(resp, netsec.MaxAPIBodyBytes)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}

	var feed struct {
		Entries []struct {
			ID        string `xml:"id"`
			Title     string `xml:"title"`
			Summary   string `xml:"summary"`
			Published string `xml:"published"`
			Updated   string `xml:"updated"`
			DOI       string `xml:"doi"`
			Authors   []struct{ Name string `xml:"name"` } `xml:"author"`
			Links     []struct {
				Href  string `xml:"href,attr"`
				Title string `xml:"title,attr"`
				Type  string `xml:"type,attr"`
			} `xml:"link"`
			Categories []struct {
				Term string `xml:"term,attr"`
			} `xml:"category"`
		} `xml:"entry"`
	}
	if err := xml.Unmarshal(body, &feed); err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("parse arxiv atom: %v", err)}
	}

	now := time.Now().UTC()
	var items []*model.SignalItem
	for _, e := range feed.Entries {
		baseID := strings.TrimSpace(e.ID)
		version := "v1"
		if m := arxivIDRe.FindStringSubmatch(e.ID); len(m) >= 2 {
			baseID = "arxiv:" + m[1]
			if m[2] != "" {
				version = m[2]
			}
		}
		var authors []string
		for _, au := range e.Authors {
			if strings.TrimSpace(au.Name) != "" {
				authors = append(authors, strings.TrimSpace(au.Name))
			}
		}
		var cats []string
		for _, c := range e.Categories {
			if c.Term != "" {
				cats = append(cats, c.Term)
			}
		}
		pdfURL := ""
		for _, lk := range e.Links {
			if lk.Title == "pdf" || lk.Type == "application/pdf" {
				pdfURL = lk.Href
				break
			}
		}
		pub, ok := parseTimeFlexible(firstStr(e.Published, e.Updated))
		if !ok {
			pub = now
		}
		meta := map[string]any{
			"arxiv_version":    version,
			"arxiv_categories": cats,
			"pdf_url":          pdfURL,
		}
		if strings.TrimSpace(e.DOI) != "" {
			meta["doi"] = strings.TrimSpace(e.DOI)
		}
		title := strings.Join(strings.Fields(e.Title), " ")
		summary := strings.Join(strings.Fields(e.Summary), " ")
		items = append(items, &model.SignalItem{
			SourceID:           req.Source.ID,
			SourceFamily:       req.SourceFamilyOrDefault("academic_arxiv"),
			Category:           req.Source.Category,
			Kind:               "paper",
			ExternalUID:        baseID, // Same base ID allows L2 revision+1 when v2 updates summary
			CanonicalURL:       strings.TrimSpace(e.ID),
			Title:              title,
			Summary:            truncateRunes(summary, 1000),
			BodyText:           summary,
			Authors:            authors,
			PublishedAt:        pub,
			PublishedEstimated: !ok,
			FetchedAt:          now,
			Metadata:           meta,
		})
	}

	return &FetchResult{
		Items:          items,
		NextCheckpoint: &model.Checkpoint{SourceID: req.Source.ID, WatermarkUnix: now.Unix(), Extra: map[string]any{}},
		LatencyMs:      time.Since(start).Milliseconds(),
	}, nil
}

func (r FetchRequest) SourceFamilyOrDefault(def string) string {
	if strings.TrimSpace(r.Source.SourceFamily) != "" {
		return r.Source.SourceFamily
	}
	return def
}
