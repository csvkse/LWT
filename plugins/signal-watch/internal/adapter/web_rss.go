package adapter

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"net/http"
	"strings"
	"time"

	"lwt/plugins/signal-watch/internal/content"
	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/netsec"
)

type webRSSConfig struct {
	FeedURL          string `json:"feedUrl"`
	FetchFullArticle bool   `json:"fetchFullArticle"`
	ArticleSelector  string `json:"articleSelector"`
	MaxItemsPerRun   int    `json:"maxItemsPerRun"`
}

type WebRSSAdapter struct {
	limiter *DomainRateLimiter
}

func NewWebRSSAdapter(lim *DomainRateLimiter) *WebRSSAdapter {
	return &WebRSSAdapter{limiter: lim}
}

func (a *WebRSSAdapter) Type() string { return "web_rss" }

func (a *WebRSSAdapter) Capabilities() AdapterCapabilities {
	return AdapterCapabilities{SupportsETag: true, MaxItemsPerRun: 200}
}

func (a *WebRSSAdapter) ValidateConfig(raw json.RawMessage, netCfg model.NetworkConfig) error {
	var cfg webRSSConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("web_rss config: %w", err)
	}
	if strings.TrimSpace(cfg.FeedURL) == "" {
		return fmt.Errorf("web_rss: feedUrl is required")
	}
	return netsec.ValidateNetworkConfig(cfg.FeedURL, netCfg)
}

func (a *WebRSSAdapter) Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error) {
	start := time.Now()
	var cfg webRSSConfig
	if err := json.Unmarshal(req.Source.Config, &cfg); err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	if err := a.limiter.Wait(ctx, cfg.FeedURL, time.Duration(req.Source.Politeness.MinIntervalSec)*time.Second); err != nil {
		return nil, err
	}
	client, err := getClient(req)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.FeedURL, nil)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	httpReq.Header.Set("User-Agent", "LWT-SignalWatch/0.1")
	if req.Checkpoint != nil && !req.DryRun {
		if req.Checkpoint.ETag != "" {
			httpReq.Header.Set("If-None-Match", req.Checkpoint.ETag)
		}
		if req.Checkpoint.LastModified != "" {
			httpReq.Header.Set("If-Modified-Since", req.Checkpoint.LastModified)
		}
	}

	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotModified {
		return &FetchResult{
			NotModified:    true,
			NextCheckpoint: req.Checkpoint,
			LatencyMs:      time.Since(start).Milliseconds(),
		}, nil
	}
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
		return nil, &AdapterError{Code: ErrCodeChallengeBlocked, Message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}

	body, err := netsec.ReadBoundedBody(resp, netsec.MaxWebBodyBytes)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}

	maxItems := req.MaxItems
	if cfg.MaxItemsPerRun > 0 && (maxItems <= 0 || cfg.MaxItemsPerRun < maxItems) {
		maxItems = cfg.MaxItemsPerRun
	}
	if maxItems <= 0 {
		maxItems = 50
	}
	if req.DryRun && maxItems > 5 {
		maxItems = 5
	}

	items, err := parseFeedBytes(body, req.Source, maxItems)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("parse feed: %v", err)}
	}

	mode := effectiveContentMode(req)
	if mode == "metadata_only" && cfg.FetchFullArticle && !req.DryRun && !req.QuotaExceeded {
		mode = "full_text"
	}
	if mode != "metadata_only" {
		for _, it := range items {
			if it.CanonicalURL == "" {
				continue
			}
			ext := content.FetchContent(ctx, client, it.CanonicalURL, mode, cfg.ArticleSelector, it.Summary)
			if ext.Markdown != "" {
				it.BodyText = ext.Markdown
			}
			if ext.Summary != "" {
				it.Summary = ext.Summary
			}
			it.BodyTruncated = ext.Truncated
			it.ContentDegraded = ext.Degraded
			it.DegradeReason = ext.DegradeReason
		}
	}

	nextCP := &model.Checkpoint{
		SourceID:      req.Source.ID,
		ETag:          resp.Header.Get("ETag"),
		LastModified:  resp.Header.Get("Last-Modified"),
		WatermarkUnix: time.Now().UTC().Unix(),
		Extra:         map[string]any{},
	}
	if req.Checkpoint != nil && req.Checkpoint.Extra != nil {
		nextCP.Extra = req.Checkpoint.Extra
	}

	return &FetchResult{
		Items:          items,
		NextCheckpoint: nextCP,
		LatencyMs:      time.Since(start).Milliseconds(),
	}, nil
}

type rssDoc struct {
	Channel struct {
		Items []struct {
			Title       string `xml:"title"`
			Link        string `xml:"link"`
			GUID        string `xml:"guid"`
			Description string `xml:"description"`
			PubDate     string `xml:"pubDate"`
			Author      string `xml:"author"`
			Creator     string `xml:"creator"`
		} `xml:"item"`
	} `xml:"channel"`
}

type atomDoc struct {
	Entries []struct {
		ID        string `xml:"id"`
		Title     string `xml:"title"`
		Summary   string `xml:"summary"`
		Content   string `xml:"content"`
		Updated   string `xml:"updated"`
		Published string `xml:"published"`
		Links     []struct {
			Href string `xml:"href,attr"`
			Rel  string `xml:"rel,attr"`
		} `xml:"link"`
		Authors []struct {
			Name string `xml:"name"`
		} `xml:"author"`
	} `xml:"entry"`
}

type jsonFeedDoc struct {
	Items []struct {
		ID            string   `json:"id"`
		URL           string   `json:"url"`
		Title         string   `json:"title"`
		Summary       string   `json:"summary"`
		ContentText   string   `json:"content_text"`
		ContentHTML   string   `json:"content_html"`
		DatePublished string   `json:"date_published"`
		Authors       []struct{ Name string `json:"name"` } `json:"authors"`
	} `json:"items"`
}

func parseFeedBytes(data []byte, src model.SourceConfig, limit int) ([]*model.SignalItem, error) {
	trimmed := strings.TrimSpace(string(data))
	now := time.Now().UTC()
	var items []*model.SignalItem

	// JSON Feed
	if strings.HasPrefix(trimmed, "{") {
		var jf jsonFeedDoc
		if err := json.Unmarshal(data, &jf); err == nil && len(jf.Items) > 0 {
			for i, e := range jf.Items {
				if i >= limit {
					break
				}
				pub, ok := parseTimeFlexible(e.DatePublished)
				if !ok {
					pub = now
				}
				var authors []string
				for _, au := range e.Authors {
					if au.Name != "" {
						authors = append(authors, au.Name)
					}
				}
				summary := e.Summary
				if summary == "" {
					summary = e.ContentText
				}
				items = append(items, &model.SignalItem{
					SourceID:           src.ID,
					SourceFamily:       src.SourceFamily,
					Category:           src.Category,
					Kind:               "feed",
					ExternalUID:        firstStr(e.ID, e.URL),
					CanonicalURL:       e.URL,
					Title:              strings.TrimSpace(e.Title),
					Summary:            strings.TrimSpace(summary),
					BodyText:           e.ContentText,
					Authors:            authors,
					PublishedAt:        pub,
					PublishedEstimated: !ok,
					FetchedAt:          now,
				})
			}
			return items, nil
		}
	}

	// RSS 2.0
	var rss rssDoc
	if err := xml.Unmarshal(data, &rss); err == nil && len(rss.Channel.Items) > 0 {
		for i, e := range rss.Channel.Items {
			if i >= limit {
				break
			}
			pub, ok := parseTimeFlexible(e.PubDate)
			if !ok {
				pub = now
			}
			var authors []string
			if a := firstStr(e.Author, e.Creator); a != "" {
				authors = []string{a}
			}
			items = append(items, &model.SignalItem{
				SourceID:           src.ID,
				SourceFamily:       src.SourceFamily,
				Category:           src.Category,
				Kind:               "feed",
				ExternalUID:        firstStr(e.GUID, e.Link),
				CanonicalURL:       strings.TrimSpace(e.Link),
				Title:              strings.TrimSpace(e.Title),
				Summary:            strings.TrimSpace(stripTags(e.Description)),
				Authors:            authors,
				PublishedAt:        pub,
				PublishedEstimated: !ok,
				FetchedAt:          now,
			})
		}
		return items, nil
	}

	// Atom
	var atom atomDoc
	if err := xml.Unmarshal(data, &atom); err == nil && len(atom.Entries) > 0 {
		for i, e := range atom.Entries {
			if i >= limit {
				break
			}
			link := ""
			for _, lk := range e.Links {
				if lk.Rel == "" || lk.Rel == "alternate" {
					link = lk.Href
					break
				}
			}
			if link == "" && len(e.Links) > 0 {
				link = e.Links[0].Href
			}
			pub, ok := parseTimeFlexible(firstStr(e.Published, e.Updated))
			if !ok {
				pub = now
			}
			var authors []string
			for _, au := range e.Authors {
				if strings.TrimSpace(au.Name) != "" {
					authors = append(authors, strings.TrimSpace(au.Name))
				}
			}
			sum := stripTags(firstStr(e.Summary, e.Content))
			items = append(items, &model.SignalItem{
				SourceID:           src.ID,
				SourceFamily:       src.SourceFamily,
				Category:           src.Category,
				Kind:               "feed",
				ExternalUID:        firstStr(e.ID, link),
				CanonicalURL:       strings.TrimSpace(link),
				Title:              strings.TrimSpace(e.Title),
				Summary:            strings.TrimSpace(sum),
				Authors:            authors,
				PublishedAt:        pub,
				PublishedEstimated: !ok,
				FetchedAt:          now,
			})
		}
		return items, nil
	}

	return nil, fmt.Errorf("unrecognized feed format")
}

func firstStr(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func stripTags(s string) string {
	if !strings.Contains(s, "<") {
		return s
	}
	md, _ := content.HTMLToMarkdown("<div>"+s+"</div>", "", 2048)
	return md
}
