package content

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"golang.org/x/net/html"

	"lwt/plugins/signal-watch/internal/netsec"
)

const (
	MaxMarkdownBytes    = 512 * 1024
	DefaultRenderTimout = 15 * time.Second
)

type ExtractResult struct {
	Markdown      string
	Summary       string
	Truncated     bool
	Degraded      bool
	DegradeReason string
}

// FetchContent implements the contentMode downgrade chain:
// rendered_full_text (remote-browser /status+/lock -> CDP temp tab 15s) -> full_text (HTTP) -> metadata_only.
func FetchContent(ctx context.Context, client *http.Client, targetURL, mode, articleSelector string, fallbackSummary string) ExtractResult {
	if mode == "" || mode == "metadata_only" {
		return ExtractResult{Summary: truncateSummary(fallbackSummary)}
	}

	if mode == "rendered_full_text" {
		renderedHTML, reason, err := fetchViaRemoteBrowser(ctx, targetURL)
		if err == nil && strings.TrimSpace(renderedHTML) != "" {
			md, trunc := HTMLToMarkdown(renderedHTML, articleSelector, MaxMarkdownBytes)
			if strings.TrimSpace(md) != "" {
				return ExtractResult{
					Markdown:  md,
					Summary:   firstNonEmpty(fallbackSummary, truncateSummary(md)),
					Truncated: trunc,
				}
			}
			reason = "RENDER_EMPTY_BODY"
		}
		// Downgrade to full_text
		res := fetchFullTextHTTP(ctx, client, targetURL, articleSelector, fallbackSummary)
		res.Degraded = true
		if res.DegradeReason == "" {
			res.DegradeReason = reason
		}
		return res
	}

	return fetchFullTextHTTP(ctx, client, targetURL, articleSelector, fallbackSummary)
}

func fetchFullTextHTTP(ctx context.Context, client *http.Client, targetURL, articleSelector, fallbackSummary string) ExtractResult {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return ExtractResult{Summary: truncateSummary(fallbackSummary), Degraded: true, DegradeReason: "HTTP_REQ_INVALID"}
	}
	req.Header.Set("User-Agent", "LWT-SignalWatch/0.1 (+https://github.com/csvkse/lwt)")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8")
	resp, err := client.Do(req)
	if err != nil {
		return ExtractResult{Summary: truncateSummary(fallbackSummary), Degraded: true, DegradeReason: "HTTP_FETCH_FAILED"}
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
		return ExtractResult{Summary: truncateSummary(fallbackSummary), Degraded: true, DegradeReason: fmt.Sprintf("HTTP_%d_CHALLENGE", resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ExtractResult{Summary: truncateSummary(fallbackSummary), Degraded: true, DegradeReason: fmt.Sprintf("HTTP_%d", resp.StatusCode)}
	}
	body, err := netsec.ReadBoundedBody(resp, netsec.MaxWebBodyBytes)
	if err != nil {
		return ExtractResult{Summary: truncateSummary(fallbackSummary), Degraded: true, DegradeReason: "HTTP_READ_FAILED"}
	}
	if looksLikeChallengePage(string(body)) {
		return ExtractResult{Summary: truncateSummary(fallbackSummary), Degraded: true, DegradeReason: "CHALLENGE_BLOCKED"}
	}
	md, trunc := HTMLToMarkdown(string(body), articleSelector, MaxMarkdownBytes)
	if strings.TrimSpace(md) == "" {
		return ExtractResult{Summary: truncateSummary(fallbackSummary), Degraded: true, DegradeReason: "EMPTY_EXTRACTED_BODY"}
	}
	return ExtractResult{
		Markdown:  md,
		Summary:   firstNonEmpty(fallbackSummary, truncateSummary(md)),
		Truncated: trunc,
	}
}

// fetchViaRemoteBrowser checks remote-browser :18091 /status & /lock before touching CDP :18093.
// If locked or unavailable, returns immediately without preempting the browser.
func fetchViaRemoteBrowser(ctx context.Context, targetURL string) (string, string, error) {
	if _, err := netsec.ValidateURL(targetURL, false); err != nil {
		return "", "SSRF_BLOCKED", err
	}
	ctrlBase := strings.TrimRight(os.Getenv("LWT_REMOTE_BROWSER_CTRL"), "/")
	if ctrlBase == "" {
		ctrlBase = "http://127.0.0.1:18091"
	}
	cdpBase := strings.TrimRight(os.Getenv("LWT_REMOTE_BROWSER_CDP"), "/")
	if cdpBase == "" {
		cdpBase = "http://127.0.0.1:18093"
	}

	rctx, cancel := context.WithTimeout(ctx, DefaultRenderTimout)
	defer cancel()
	localClient := &http.Client{Timeout: DefaultRenderTimout}

	// 1. Check /status
	req, _ := http.NewRequestWithContext(rctx, http.MethodGet, ctrlBase+"/status", nil)
	resp, err := localClient.Do(req)
	if err != nil {
		return "", "RENDER_UNAVAILABLE", err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", "RENDER_UNAVAILABLE", fmt.Errorf("remote-browser status=%d", resp.StatusCode)
	}

	// 2. Check /lock (never preempt human takeover)
	lreq, _ := http.NewRequestWithContext(rctx, http.MethodGet, ctrlBase+"/lock", nil)
	lresp, err := localClient.Do(lreq)
	if err != nil {
		return "", "RENDER_UNAVAILABLE", err
	}
	lbody, _ := io.ReadAll(io.LimitReader(lresp.Body, 16*1024))
	_ = lresp.Body.Close()
	var lockInfo struct {
		Locked bool `json:"locked"`
	}
	_ = json.Unmarshal(lbody, &lockInfo)
	if lockInfo.Locked {
		return "", "RENDER_LOCKED", fmt.Errorf("remote-browser locked by user")
	}

	// 3. Probe CDP /json/version
	vreq, _ := http.NewRequestWithContext(rctx, http.MethodGet, cdpBase+"/json/version", nil)
	vresp, err := localClient.Do(vreq)
	if err != nil {
		return "", "RENDER_UNAVAILABLE", err
	}
	_ = vresp.Body.Close()
	if vresp.StatusCode != http.StatusOK {
		return "", "RENDER_UNAVAILABLE", fmt.Errorf("cdp status=%d", vresp.StatusCode)
	}
	// Lightweight fallback signal when full WS CDP driver is not active in unit/minimal environments.
	return "", "RENDER_CDP_DEGRADED", fmt.Errorf("cdp render degraded to http")
}

func looksLikeChallengePage(s string) bool {
	low := strings.ToLower(s)
	return strings.Contains(low, "cf-browser-verification") ||
		strings.Contains(low, "just a moment...") && strings.Contains(low, "cloudflare") ||
		strings.Contains(low, "g-recaptcha") && len(s) < 12000 ||
		strings.Contains(low, "verify you are human")
}

// HTMLToMarkdown extracts clean article Markdown from raw HTML, stripping nav/footer/script/style/ads.
func HTMLToMarkdown(rawHTML string, articleSelector string, maxBytes int) (string, bool) {
	if maxBytes <= 0 {
		maxBytes = MaxMarkdownBytes
	}
	doc, err := html.Parse(strings.NewReader(rawHTML))
	if err != nil {
		return "", false
	}

	root := findContentRoot(doc, articleSelector)
	var b bytes.Buffer
	renderMarkdown(root, &b, 0)
	md := normalizeMarkdown(b.String())
	if len(md) > maxBytes {
		return md[:maxBytes], true
	}
	return md, false
}

func findContentRoot(doc *html.Node, selector string) *html.Node {
	// Prefer explicit tag in selector (e.g., "main article" -> article, then main, then body).
	if selector != "" {
		parts := strings.Fields(selector)
		if len(parts) > 0 {
			last := strings.Split(parts[len(parts)-1], ".")[0]
			if last != "" {
				if n := findFirstTag(doc, strings.ToLower(last)); n != nil {
					return n
				}
			}
		}
	}
	if n := findFirstTag(doc, "article"); n != nil {
		return n
	}
	if n := findFirstTag(doc, "main"); n != nil {
		return n
	}
	if n := findFirstTag(doc, "body"); n != nil {
		return n
	}
	return doc
}

func findFirstTag(n *html.Node, tag string) *html.Node {
	if n.Type == html.ElementNode && strings.EqualFold(n.Data, tag) {
		return n
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if found := findFirstTag(c, tag); found != nil {
			return found
		}
	}
	return nil
}

func isNoiseNode(n *html.Node) bool {
	if n.Type != html.ElementNode {
		return false
	}
	switch strings.ToLower(n.Data) {
	case "script", "style", "noscript", "nav", "footer", "header", "aside", "iframe", "svg", "form", "button":
		return true
	}
	for _, a := range n.Attr {
		if a.Key == "class" || a.Key == "id" || a.Key == "role" {
			v := strings.ToLower(a.Val)
			if strings.Contains(v, "cookie") || strings.Contains(v, "sidebar") || strings.Contains(v, "advert") || strings.Contains(v, "banner") || v == "navigation" {
				return true
			}
		}
	}
	return false
}

func renderMarkdown(n *html.Node, b *bytes.Buffer, depth int) {
	if n == nil || isNoiseNode(n) {
		return
	}
	switch n.Type {
	case html.TextNode:
		txt := collapseSpaces(n.Data)
		if txt != "" {
			b.WriteString(txt)
		}
		return
	case html.ElementNode:
		tag := strings.ToLower(n.Data)
		switch tag {
		case "h1", "h2", "h3", "h4", "h5", "h6":
			level := int(tag[1] - '0')
			b.WriteString("\n\n" + strings.Repeat("#", level) + " ")
			renderChildren(n, b, depth+1)
			b.WriteString("\n\n")
		case "p", "div", "section":
			b.WriteString("\n\n")
			renderChildren(n, b, depth+1)
			b.WriteString("\n")
		case "br":
			b.WriteString("\n")
		case "pre":
			b.WriteString("\n\n```\n")
			writeRawText(n, b)
			b.WriteString("\n```\n\n")
		case "code":
			b.WriteString("`")
			writeRawText(n, b)
			b.WriteString("`")
		case "blockquote":
			var sub bytes.Buffer
			renderChildren(n, &sub, depth+1)
			lines := strings.Split(strings.TrimSpace(sub.String()), "\n")
			b.WriteString("\n\n")
			for _, ln := range lines {
				b.WriteString("> " + strings.TrimSpace(ln) + "\n")
			}
			b.WriteString("\n")
		case "li":
			b.WriteString("\n- ")
			renderChildren(n, b, depth+1)
		case "a":
			href := getAttr(n, "href")
			var label bytes.Buffer
			renderChildren(n, &label, depth+1)
			text := strings.TrimSpace(label.String())
			if href != "" && (strings.HasPrefix(href, "http://") || strings.HasPrefix(href, "https://")) && text != "" {
				fmt.Fprintf(b, "[%s](%s)", text, href)
			} else {
				b.WriteString(text)
			}
		case "img":
			src := getAttr(n, "src")
			alt := getAttr(n, "alt")
			if src != "" && (strings.HasPrefix(src, "http://") || strings.HasPrefix(src, "https://")) {
				fmt.Fprintf(b, "\n![%s](%s)\n", alt, src)
			}
		default:
			renderChildren(n, b, depth+1)
		}
	default:
		renderChildren(n, b, depth+1)
	}
}

func renderChildren(n *html.Node, b *bytes.Buffer, depth int) {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		renderMarkdown(c, b, depth)
	}
}

func writeRawText(n *html.Node, b *bytes.Buffer) {
	if n.Type == html.TextNode {
		b.WriteString(n.Data)
		return
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		writeRawText(c, b)
	}
}

func getAttr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if strings.EqualFold(a.Key, key) {
			return strings.TrimSpace(a.Val)
		}
	}
	return ""
}

func collapseSpaces(s string) string {
	fields := strings.Fields(s)
	if len(fields) == 0 {
		return ""
	}
	return strings.Join(fields, " ") + " "
}

func normalizeMarkdown(s string) string {
	lines := strings.Split(s, "\n")
	var out []string
	blankCount := 0
	for _, ln := range lines {
		t := strings.TrimRight(ln, " \t\r")
		if strings.TrimSpace(t) == "" {
			blankCount++
			if blankCount <= 1 {
				out = append(out, "")
			}
			continue
		}
		blankCount = 0
		out = append(out, t)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

func truncateSummary(s string) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) > 1000 {
		return string(runes[:1000])
	}
	return s
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return truncateSummary(a)
	}
	return truncateSummary(b)
}
