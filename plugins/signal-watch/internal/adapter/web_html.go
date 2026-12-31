package adapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/html"

	"lwt/plugins/signal-watch/internal/content"
	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/netsec"
)

type webHTMLSelectors struct {
	Item  string `json:"item"`
	Title string `json:"title"`
	Link  string `json:"link"`
	Time  string `json:"time"`
}

type webHTMLConfig struct {
	URL             string           `json:"url"`
	Selectors       webHTMLSelectors `json:"selectors"`
	ArticleSelector string           `json:"articleSelector"`
	MaxItemsPerRun  int              `json:"maxItemsPerRun"`
}

type WebHTMLAdapter struct {
	limiter *DomainRateLimiter
}

func NewWebHTMLAdapter(lim *DomainRateLimiter) *WebHTMLAdapter {
	return &WebHTMLAdapter{limiter: lim}
}

func (a *WebHTMLAdapter) Type() string { return "web_html" }

func (a *WebHTMLAdapter) Capabilities() AdapterCapabilities {
	return AdapterCapabilities{SupportsETag: true, MaxItemsPerRun: 100}
}

func (a *WebHTMLAdapter) ValidateConfig(raw json.RawMessage, netCfg model.NetworkConfig) error {
	var cfg webHTMLConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("web_html config: %w", err)
	}
	if strings.TrimSpace(cfg.URL) == "" {
		return fmt.Errorf("web_html: url is required")
	}
	return netsec.ValidateNetworkConfig(cfg.URL, netCfg)
}

func (a *WebHTMLAdapter) Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error) {
	start := time.Now()
	var cfg webHTMLConfig
	if err := json.Unmarshal(req.Source.Config, &cfg); err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	if err := a.limiter.Wait(ctx, cfg.URL, time.Duration(req.Source.Politeness.MinIntervalSec)*time.Second); err != nil {
		return nil, err
	}
	client, err := getClient(req)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.URL, nil)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	httpReq.Header.Set("User-Agent", "LWT-SignalWatch/0.1")
	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}
	defer resp.Body.Close()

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

	doc, err := html.Parse(strings.NewReader(string(body)))
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}
	baseURL, _ := url.Parse(cfg.URL)

	maxItems := req.MaxItems
	if cfg.MaxItemsPerRun > 0 && (maxItems <= 0 || cfg.MaxItemsPerRun < maxItems) {
		maxItems = cfg.MaxItemsPerRun
	}
	if maxItems <= 0 {
		maxItems = 30
	}
	if req.DryRun && maxItems > 5 {
		maxItems = 5
	}

	nodes := selectNodes(doc, firstStr(cfg.Selectors.Item, "article"))
	now := time.Now().UTC()
	var items []*model.SignalItem
	for _, n := range nodes {
		if len(items) >= maxItems {
			break
		}
		title := extractSelectorValue(n, firstStr(cfg.Selectors.Title, "h2,h3,a"))
		href := extractSelectorValue(n, firstStr(cfg.Selectors.Link, "a@href"))
		if title == "" || href == "" {
			continue
		}
		resolvedLink := href
		if baseURL != nil {
			if u, perr := baseURL.Parse(href); perr == nil {
				resolvedLink = u.String()
			}
		}
		timeStr := extractSelectorValue(n, firstStr(cfg.Selectors.Time, "time@datetime"))
		pub, ok := parseTimeFlexible(timeStr)
		if !ok {
			pub = now
		}
		items = append(items, &model.SignalItem{
			SourceID:           req.Source.ID,
			SourceFamily:       req.Source.SourceFamily,
			Category:           req.Source.Category,
			Kind:               "web",
			ExternalUID:        resolvedLink,
			CanonicalURL:       resolvedLink,
			Title:              title,
			PublishedAt:        pub,
			PublishedEstimated: !ok,
			FetchedAt:          now,
		})
	}

	mode := effectiveContentMode(req)
	if mode != "metadata_only" {
		for _, it := range items {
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
		WatermarkUnix: now.Unix(),
		Extra:         map[string]any{},
	}
	return &FetchResult{
		Items:          items,
		NextCheckpoint: nextCP,
		LatencyMs:      time.Since(start).Milliseconds(),
	}, nil
}

// selectNodes matches simple CSS tag/class descendant chains (e.g., "article a", "article.post").
func selectNodes(root *html.Node, selector string) []*html.Node {
	parts := strings.Fields(selector)
	if len(parts) == 0 {
		return nil
	}
	current := []*html.Node{root}
	for _, seg := range parts {
		var next []*html.Node
		for _, base := range current {
			collectMatching(base, seg, &next)
		}
		current = next
	}
	return current
}

func collectMatching(n *html.Node, seg string, out *[]*html.Node) {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.ElementNode && matchesSimpleSelector(c, seg) {
			*out = append(*out, c)
		}
		collectMatching(c, seg, out)
	}
}

func matchesSimpleSelector(n *html.Node, seg string) bool {
	if n.Type != html.ElementNode {
		return false
	}
	tag, class, hasClass := strings.Cut(seg, ".")
	if tag != "" && !strings.EqualFold(n.Data, tag) {
		return false
	}
	if hasClass && class != "" {
		for _, a := range n.Attr {
			if a.Key == "class" {
				for _, tok := range strings.Fields(a.Val) {
					if tok == class {
						return true
					}
				}
			}
		}
		return false
	}
	return true
}

func extractSelectorValue(n *html.Node, spec string) string {
	for _, alt := range strings.Split(spec, ",") {
		alt = strings.TrimSpace(alt)
		if alt == "" {
			continue
		}
		sel, attr, hasAttr := strings.Cut(alt, "@")
		var target *html.Node
		if strings.TrimSpace(sel) == "" {
			target = n
		} else {
			matched := selectNodes(n, sel)
			if len(matched) > 0 {
				target = matched[0]
			}
		}
		if target == nil {
			continue
		}
		if hasAttr {
			for _, a := range target.Attr {
				if strings.EqualFold(a.Key, attr) && strings.TrimSpace(a.Val) != "" {
					return strings.TrimSpace(a.Val)
				}
			}
		} else {
			txt := strings.TrimSpace(collectText(target))
			if txt != "" {
				return txt
			}
		}
	}
	return ""
}

func collectText(n *html.Node) string {
	if n.Type == html.TextNode {
		return n.Data
	}
	var b strings.Builder
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		b.WriteString(collectText(c))
	}
	return strings.Join(strings.Fields(b.String()), " ")
}
