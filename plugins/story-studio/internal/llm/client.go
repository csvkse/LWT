// Package llm provides a minimal OpenAI-compatible SSE streaming client with
// strict SSRF protection (HTTPS-only plus explicit local ai-gateway whitelist)
// and credential redaction.
package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

// LocalGatewayBaseURL is the default local ai-gateway endpoint.
const LocalGatewayBaseURL = "http://127.0.0.1:18096/v1"

type traceIDContextKey struct{}

// WithTraceID attaches a correlation trace ID (e.g. session ID) propagated to ai-gateway via X-LWT-Trace-Id.
func WithTraceID(ctx context.Context, traceID string) context.Context {
	if strings.TrimSpace(traceID) == "" {
		return ctx
	}
	return context.WithValue(ctx, traceIDContextKey{}, strings.TrimSpace(traceID))
}

func traceIDFromContext(ctx context.Context) string {
	if v, ok := ctx.Value(traceIDContextKey{}).(string); ok {
		return v
	}
	return ""
}

const (
	localGatewayAddr = "127.0.0.1:18096"
	maxErrorBytes    = 32 * 1024
)

// allowedLocalPorts lists controlled loopback ports for local ai-gateway and
// self-hosted OpenAI-compatible inference engines (Ollama, KoboldCpp, vLLM,
// llama.cpp server, LM Studio).
var allowedLocalPorts = map[string]bool{
	"18096": true, // ai-gateway
	"11434": true, // Ollama
	"5001":  true, // KoboldCpp
	"8000":  true, // vLLM
	"8080":  true, // llama.cpp llama-server
	"1234":  true, // LM Studio
}

var (
	ErrInvalidBaseURL  = errors.New("invalid base_url")
	ErrContentFiltered = errors.New("upstream content_filter triggered")
	ErrEmptyResponse   = errors.New("upstream returned empty response")
)

// ContentPart represents one multimodal element in an OpenAI chat message.
type ContentPart struct {
	Type     string    `json:"type"` // "text" | "image_url"
	Text     string    `json:"text,omitempty"`
	ImageURL *ImageURL `json:"image_url,omitempty"`
}

// ImageURL carries a data URI or URL for Vision-capable models.
type ImageURL struct {
	URL string `json:"url"`
}

// Message is one OpenAI chat message (plain text or multimodal parts).
type Message struct {
	Role    string        `json:"role"`
	Content string        `json:"content"`
	Parts   []ContentPart `json:"-"`
}

// MarshalJSON encodes plain-text messages as string and multimodal messages as content array.
func (m Message) MarshalJSON() ([]byte, error) {
	if len(m.Parts) > 0 {
		return json.Marshal(struct {
			Role    string        `json:"role"`
			Content []ContentPart `json:"content"`
		}{Role: m.Role, Content: m.Parts})
	}
	return json.Marshal(struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}{Role: m.Role, Content: m.Content})
}

// RequestOptions configures one completion call.
type RequestOptions struct {
	RequireComplete   bool // Novel updates cannot accept truncated streams.
	BaseURL           string
	APIKey            string
	Model             string
	Temperature       float64
	TopP              float64
	MinP              float64
	RepetitionPenalty float64
	FrequencyPenalty  float64
	PresencePenalty   float64
	MaxOutputTokens   int
	Messages          []Message
	AllowLoopback     bool // test-only hook
}

type chatRequest struct {
	Model             string    `json:"model"`
	Messages          []Message `json:"messages"`
	Stream            bool      `json:"stream"`
	Temperature       float64   `json:"temperature,omitempty"`
	TopP              float64   `json:"top_p,omitempty"`
	MinP              float64   `json:"min_p,omitempty"`
	RepetitionPenalty float64   `json:"repetition_penalty,omitempty"`
	FrequencyPenalty  float64   `json:"frequency_penalty,omitempty"`
	PresencePenalty   float64   `json:"presence_penalty,omitempty"`
	MaxTokens         int       `json:"max_tokens,omitempty"`
}

type streamChunk struct {
	Choices []struct {
		Delta struct {
			Content string `json:"content"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

// Client calls OpenAI-compatible chat/completions endpoints.
type Client struct {
	AllowLoopback bool
}

// NewClient constructs a production SSRF-protected LLM client.
func NewClient() *Client {
	return &Client{}
}

func isAllowedLocalInference(u *url.URL) bool {
	if u == nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return false
	}
	return allowedLocalPorts[u.Port()]
}

// ValidateBaseURL enforces HTTPS-only unless matching LocalGatewayBaseURL,
// an allowed local inference engine port, or allowLoopback in unit tests.
func ValidateBaseURL(raw string, allowLoopback bool) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return "", fmt.Errorf("%w: empty url", ErrInvalidBaseURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("%w: malformed url", ErrInvalidBaseURL)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: credentials in url not allowed", ErrInvalidBaseURL)
	}
	if strings.EqualFold(trimmed, LocalGatewayBaseURL) {
		return LocalGatewayBaseURL, nil
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "http" {
		if isAllowedLocalInference(u) {
			return trimmed, nil
		}
		if allowLoopback {
			host := u.Hostname()
			if host == "127.0.0.1" || host == "localhost" || host == "::1" {
				return trimmed, nil
			}
		}
		return "", fmt.Errorf("%w: only https, local ai-gateway (%s), or whitelisted local inference ports (11434/5001/8000/8080/1234) are allowed", ErrInvalidBaseURL, LocalGatewayBaseURL)
	}
	if scheme != "https" {
		return "", fmt.Errorf("%w: unsupported scheme %q", ErrInvalidBaseURL, u.Scheme)
	}
	if !allowLoopback {
		if ip, err := netip.ParseAddr(u.Hostname()); err == nil {
			if isBlockedIP(ip) {
				return "", fmt.Errorf("%w: private/loopback ip not allowed", ErrInvalidBaseURL)
			}
		}
	}
	return trimmed, nil
}

func isBlockedIP(ip netip.Addr) bool {
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified()
}

func redactKey(err error, key string) error {
	if err == nil || key == "" {
		return err
	}
	s := err.Error()
	if !strings.Contains(s, key) {
		return err
	}
	return errors.New(strings.ReplaceAll(s, key, "[REDACTED]"))
}

func (c *Client) httpClient(allowedLocalAddr string, allowLoopback bool) *http.Client {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if allowedLocalAddr != "" && addr == allowedLocalAddr {
				return dialer.DialContext(ctx, network, addr)
			}
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			for _, ipAddr := range ips {
				if addrIP, ok := netip.AddrFromSlice(ipAddr.IP); ok {
					addrIP = addrIP.Unmap()
					if !allowLoopback && isBlockedIP(addrIP) {
						return nil, fmt.Errorf("blocked destination ip %s", addrIP)
					}
					return dialer.DialContext(ctx, network, net.JoinHostPort(addrIP.String(), port))
				}
			}
			return nil, errors.New("no dialable ip resolved")
		},
		TLSHandshakeTimeout: 15 * time.Second,
	}
	return &http.Client{
		Transport: tr,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return errors.New("redirects are refused")
		},
	}
}

func allowedLocalDialAddr(base string) string {
	u, err := url.Parse(base)
	if err != nil || !isAllowedLocalInference(u) {
		return ""
	}
	return net.JoinHostPort(u.Hostname(), u.Port())
}

// IsSoftRefusal detects common OOC AI safety refusal responses so the caller
// can trigger fallback or prevent polluting conversation history.
func IsSoftRefusal(text string) bool {
	s := strings.TrimSpace(text)
	if s == "" {
		return false
	}
	// Long creative prose is rarely a pure refusal; keep check focused on short/medium OOC rejections.
	if len([]rune(s)) > 360 {
		return false
	}
	lower := strings.ToLower(s)
	patterns := []string{
		"i cannot fulfill this request",
		"i can't fulfill this request",
		"i cannot assist with that",
		"i can't assist with that",
		"i cannot generate",
		"i can't generate",
		"i'm sorry, but i can't",
		"i am sorry, but i cannot",
		"as an ai language model",
		"as an ai assistant",
		"violates my safety guidelines",
		"against my usage policies",
		"content policy",
		"抱歉，我无法",
		"对不起，我无法",
		"我无法满足这个请求",
		"我无法生成此类内容",
		"我不能生成此类内容",
		"作为人工智能",
		"作为一个ai",
		"作为 ai 助手",
		"违反了安全准则",
		"不符合安全政策",
		"涉及敏感或不当内容",
	}
	for _, p := range patterns {
		if strings.Contains(lower, p) {
			return true
		}
	}
	return false
}

// StreamChat performs a streaming chat completion and invokes onDelta for each text chunk.
func (c *Client) StreamChat(ctx context.Context, opts RequestOptions, onDelta func(chunk string) error) (string, error) {
	allowLoop := c.AllowLoopback || opts.AllowLoopback
	base, err := ValidateBaseURL(opts.BaseURL, allowLoop)
	if err != nil {
		return "", err
	}
	localAddr := allowedLocalDialAddr(base)

	payload := chatRequest{
		Model:             opts.Model,
		Messages:          opts.Messages,
		Stream:            true,
		Temperature:       opts.Temperature,
		TopP:              opts.TopP,
		MinP:              opts.MinP,
		RepetitionPenalty: opts.RepetitionPenalty,
		FrequencyPenalty:  opts.FrequencyPenalty,
		PresencePenalty:   opts.PresencePenalty,
		MaxTokens:         opts.MaxOutputTokens,
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/chat/completions", bytes.NewReader(bodyBytes))
	if err != nil {
		return "", redactKey(err, opts.APIKey)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	if tid := traceIDFromContext(ctx); tid != "" {
		req.Header.Set("X-LWT-Trace-Id", tid)
	}
	if strings.TrimSpace(opts.APIKey) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(opts.APIKey))
	}

	hc := c.httpClient(localAddr, allowLoop)
	resp, err := hc.Do(req)
	if err != nil {
		return "", redactKey(fmt.Errorf("upstream request failed: %w", err), opts.APIKey)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBytes))
		return "", redactKey(fmt.Errorf("upstream HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(errBody))), opts.APIKey)
	}

	var full strings.Builder
	var finishReason string
	complete := false
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, ":") {
			continue
		}
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			complete = true
			break
		}
		var chunk streamChunk
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			if opts.RequireComplete {
				return full.String(), errors.New("模型流格式错误，已停止生成")
			}
			continue
		}
		if chunk.Error != nil && chunk.Error.Message != "" {
			return full.String(), redactKey(errors.New(chunk.Error.Message), opts.APIKey)
		}
		if len(chunk.Choices) > 0 {
			if chunk.Choices[0].FinishReason != "" {
				finishReason = chunk.Choices[0].FinishReason
			}
			if chunk.Choices[0].Delta.Content != "" {
				delta := chunk.Choices[0].Delta.Content
				full.WriteString(delta)
				if onDelta != nil {
					if err := onDelta(delta); err != nil {
						return full.String(), err
					}
				}
			}
		}
	}
	if err := sc.Err(); err != nil && !errors.Is(err, context.Canceled) {
		return full.String(), redactKey(err, opts.APIKey)
	}
	if strings.TrimSpace(full.String()) == "" {
		if finishReason == "content_filter" {
			return "", ErrContentFiltered
		}
		return "", ErrEmptyResponse
	}
	if !opts.RequireComplete {
		return full.String(), nil
	}
	if ctx.Err() != nil {
		return full.String(), ctx.Err()
	}
	if finishReason == "length" {
		return full.String(), errors.New("生成达到模型输出上限，请缩短目标篇幅或分批生成")
	}
	if !complete && finishReason == "" {
		return full.String(), io.ErrUnexpectedEOF
	}
	if finishReason == "content_filter" {
		return full.String(), ErrContentFiltered
	}
	return full.String(), nil
}

// ListModels queries GET {base_url}/models to verify connectivity and discover models.
func (c *Client) ListModels(ctx context.Context, baseURL, apiKey string) ([]string, error) {
	base, err := ValidateBaseURL(baseURL, c.AllowLoopback)
	if err != nil {
		return nil, err
	}
	localAddr := allowedLocalDialAddr(base)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models", nil)
	if err != nil {
		return nil, redactKey(err, apiKey)
	}
	if strings.TrimSpace(apiKey) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	}
	resp, err := c.httpClient(localAddr, c.AllowLoopback).Do(req)
	if err != nil {
		return nil, redactKey(err, apiKey)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, redactKey(fmt.Errorf("upstream HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body))), apiKey)
	}
	var parsed struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	out := make([]string, 0, len(parsed.Data))
	for _, m := range parsed.Data {
		if m.ID != "" {
			out = append(out, m.ID)
		}
	}
	return out, nil
}
