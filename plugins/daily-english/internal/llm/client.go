// Package llm is the plugin's only external dependency: a minimal client for
// POST {base_url}/chat/completions. It enforces https-only endpoints, refuses
// redirects, blocks private/loopback/link-local destinations at dial time and
// never logs credentials.
package llm

import (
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
	"unicode"
)

const (
	// MaxResponseBytes caps the raw upstream response body.
	MaxResponseBytes = 256 * 1024
	// MaxContentChars caps choices[0].message.content.
	MaxContentChars = 64 * 1024
	// SingleCallTimeout bounds one upstream call.
	SingleCallTimeout = 45 * time.Second
	// TotalBudget bounds all calls for one generation (initial + correction).
	TotalBudget = 95 * time.Second
)

// ErrInvalidBaseURL is returned by ValidateBaseURL.
var ErrInvalidBaseURL = errors.New("invalid base_url")

// LocalGatewayBaseURL is the only non-HTTPS endpoint accepted in production:
// the co-located ai-gateway data plane on the verified fixed loopback IP,
// port and /v1 base path. Any other http/loopback/private destination stays
// blocked (https-only for everything else; redirects are still refused).
const LocalGatewayBaseURL = "http://127.0.0.1:18096/v1"

const localGatewayAddr = "127.0.0.1:18096"

// Config describes the endpoint half of the model configuration.
type Config struct {
	BaseURL    string
	ChatModel  string
	TimeoutSec int
	MaxRetries int
}

// Message is one chat message.
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type chatRequest struct {
	Model       string    `json:"model"`
	Messages    []Message `json:"messages"`
	Stream      bool      `json:"stream"`
	Temperature float64   `json:"temperature,omitempty"`
}

type chatResponse struct {
	Choices []struct {
		Message struct {
			Content string `json:"content"`
			Refusal string `json:"refusal,omitempty"`
		} `json:"message"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Error *struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	} `json:"error,omitempty"`
}

// NetworkError is a transport-level failure (DNS, dial, reset). Retryable when
// the caller context is still alive.
type NetworkError struct{ Summary string }

func (e *NetworkError) Error() string { return "LLM 请求失败: " + e.Summary }

// redactKey removes any literal occurrence of the credential from err text.
func redactKey(err error, key string) error {
	if err == nil || key == "" {
		return err
	}
	if !strings.Contains(err.Error(), key) {
		return err
	}
	clean := strings.ReplaceAll(err.Error(), key, "[REDACTED]")
	var se *StatusError
	if errors.As(err, &se) {
		cp := *se
		cp.Summary = strings.ReplaceAll(cp.Summary, key, "[REDACTED]")
		return &cp
	}
	return errors.New(clean)
}

// StatusError is a sanitised upstream failure (status code + short summary).
type StatusError struct {
	StatusCode int
	Summary    string
	Retryable  bool
}

func (e *StatusError) Error() string {
	if e.Summary != "" {
		return fmt.Sprintf("upstream HTTP %d: %s", e.StatusCode, e.Summary)
	}
	return fmt.Sprintf("upstream HTTP %d", e.StatusCode)
}

// ValidateBaseURL validates and normalises a base URL. In production mode
// (allowLoopback=false) only https is accepted. allowLoopback exists for
// in-process tests using httptest servers on 127.0.0.1 and is never set by
// production entrypoints.
func ValidateBaseURL(raw string, allowLoopback bool) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 512 {
		return "", fmt.Errorf("%w: 不能为空且不超过 512 字符", ErrInvalidBaseURL)
	}
	for _, r := range raw {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", fmt.Errorf("%w: 不能包含空白或控制字符", ErrInvalidBaseURL)
		}
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("%w: 无法解析", ErrInvalidBaseURL)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: 不允许在地址中包含用户名或密码", ErrInvalidBaseURL)
	}
	if u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "?") {
		return "", fmt.Errorf("%w: 不允许携带查询参数", ErrInvalidBaseURL)
	}
	if u.Fragment != "" || strings.Contains(raw, "#") {
		return "", fmt.Errorf("%w: 不允许携带片段", ErrInvalidBaseURL)
	}
	if u.Host == "" || u.Hostname() == "" {
		return "", fmt.Errorf("%w: 缺少主机名", ErrInvalidBaseURL)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
	case "http":
		if !(allowLoopback && isLoopbackHost(u.Hostname())) && !isLocalGatewayURL(u) {
			return "", fmt.Errorf("%w: 仅允许 https 地址（或本机 ai-gateway 固定地址 %s）", ErrInvalidBaseURL, LocalGatewayBaseURL)
		}
	default:
		return "", fmt.Errorf("%w: 仅允许 https 地址（或本机 ai-gateway 固定地址 %s）", ErrInvalidBaseURL, LocalGatewayBaseURL)
	}
	u.RawPath = ""
	u.Path = strings.TrimRight(u.Path, "/")
	if strings.Contains(u.Path, "//") || strings.Contains(u.Path, "..") {
		return "", fmt.Errorf("%w: 路径不合法", ErrInvalidBaseURL)
	}
	return u.String(), nil
}

// isLocalGatewayURL reports whether u is exactly the fixed co-located
// ai-gateway base URL: http://127.0.0.1:18096/v1 (no userinfo/query/fragment,
// no encoded path, fixed loopback IP and port, /v1 base path only).
func isLocalGatewayURL(u *url.URL) bool {
	if u == nil || !strings.EqualFold(u.Scheme, "http") {
		return false
	}
	if u.User != nil || u.Host != localGatewayAddr {
		return false
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" {
		return false
	}
	return u.Path == "/v1" || u.Path == "/v1/"
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "localhost" {
		return true
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		return ip.Unmap().IsLoopback()
	}
	return false
}

// blockedPrefixes covers non-public ranges that netip does not treat as
// private (shared CGNAT space used by some cloud metadata endpoints).
var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
}

func isBlockedAddr(addr netip.Addr) bool {
	if !addr.IsValid() {
		return true
	}
	addr = addr.Unmap()
	if addr.IsLoopback() || addr.IsPrivate() || addr.IsUnspecified() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() {
		return true
	}
	for _, p := range blockedPrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// NewBlockedDialContext returns a DialContext that resolves the host, refuses
// any non-public address (loopback, private, link-local, metadata, CGNAT) and
// dials the verified IP directly. When allowLoopback is true (tests only) the
// guard is skipped.
func NewBlockedDialContext(allowLoopback bool) func(ctx context.Context, network, addr string) (net.Conn, error) {
	base := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	if allowLoopback {
		return base.DialContext
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("dial: %w", err)
		}
		var ips []netip.Addr
		if ip, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
			ips = []netip.Addr{ip}
		} else {
			resolved, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, fmt.Errorf("resolve %s: %w", host, err)
			}
			for _, r := range resolved {
				if a, ok := netip.AddrFromSlice(r.IP); ok {
					ips = append(ips, a)
				}
			}
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("resolve %s: no addresses", host)
		}
		for _, ip := range ips {
			if isBlockedAddr(ip) {
				return nil, fmt.Errorf("目标地址被安全策略拒绝（仅允许公网地址）")
			}
		}
		var lastErr error
		for _, ip := range ips {
			conn, err := base.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
			if err == nil {
				return conn, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}
}

// NewLocalGatewayDialContext returns a DialContext that only permits the
// exact co-located ai-gateway address (127.0.0.1:18096). Every other target,
// including other loopback ports and private ranges, is refused.
func NewLocalGatewayDialContext() func(ctx context.Context, network, addr string) (net.Conn, error) {
	base := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != localGatewayAddr {
			return nil, fmt.Errorf("目标地址被安全策略拒绝（仅允许公网地址或本机 ai-gateway %s）", localGatewayAddr)
		}
		return base.DialContext(ctx, network, addr)
	}
}

// Client talks to one chat/completions endpoint with one credential.
type Client struct {
	baseURL    string
	model      string
	apiKey     string
	maxRetries int
	timeout    time.Duration
	httpClient *http.Client
	// allowLoopback mirrors the validation mode; used to keep URLs consistent.
	allowLoopback bool
	// customClient is true when a test injected its own http.Client.
	customClient bool
}

// Option customises a Client (primarily for tests).
type Option func(*Client)

// WithAllowLoopback permits http://127.0.0.1 and private addresses. Tests only.
func WithAllowLoopback() Option {
	return func(c *Client) {
		c.allowLoopback = true
		c.httpClient = newHTTPClient(true)
	}
}

// WithHTTPClient injects a custom transport (tests only). It must not follow
// redirects; CheckRedirect is left to the caller.
func WithHTTPClient(hc *http.Client) Option {
	return func(c *Client) { c.httpClient = hc; c.customClient = true }
}

// WithClock overrides time-related limits (tests only).
func WithTimeoutOverride(d time.Duration) Option {
	return func(c *Client) { c.timeout = d }
}

func newHTTPClient(allowLoopback bool) *http.Client {
	return newHTTPClientWithDial(NewBlockedDialContext(allowLoopback))
}

func newHTTPClientWithDial(dial func(ctx context.Context, network, addr string) (net.Conn, error)) *http.Client {
	transport := &http.Transport{
		Proxy:                 nil, // never route through ambient proxy env: keeps SSRF guard effective
		DialContext:           dial,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: SingleCallTimeout,
		MaxIdleConns:          4,
		IdleConnTimeout:       60 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// NewClient builds a Client. baseURL must already pass ValidateBaseURL with
// the same allowLoopback value.
func NewClient(cfg Config, apiKey string, opts ...Option) (*Client, error) {
	c := &Client{
		model:      strings.TrimSpace(cfg.ChatModel),
		apiKey:     strings.TrimSpace(apiKey),
		maxRetries: cfg.MaxRetries,
		httpClient: newHTTPClient(false),
	}
	if c.maxRetries < 0 {
		c.maxRetries = 0
	}
	if c.maxRetries > 3 {
		c.maxRetries = 3
	}
	t := time.Duration(cfg.TimeoutSec) * time.Second
	if t <= 0 {
		t = SingleCallTimeout
	}
	if t > SingleCallTimeout {
		t = SingleCallTimeout
	}
	c.timeout = t
	for _, o := range opts {
		o(c)
	}
	base, err := ValidateBaseURL(cfg.BaseURL, c.allowLoopback)
	if err != nil {
		return nil, err
	}
	c.baseURL = base
	if !c.customClient && !c.allowLoopback && base == LocalGatewayBaseURL {
		// Co-located ai-gateway: keep redirect refusal and proxy bypass, but
		// replace the public-only dialer with the exact gateway allowlist.
		c.httpClient = newHTTPClientWithDial(NewLocalGatewayDialContext())
	}
	return c, nil
}

// Configured reports whether both a base URL and a credential are present.
func (c *Client) Configured() bool {
	return c != nil && c.baseURL != "" && c.apiKey != "" && c.model != ""
}

// SanitizeSummary returns a short single-line excerpt safe for logs/errors.
// It strips control characters and collapses whitespace.
func SanitizeSummary(s string, max int) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}

// Complete sends one chat/completions request and returns the assistant
// content. Retries once on 429/5xx/network errors if configured and the
// context budget allows. Never includes the API key in errors.
func (c *Client) Complete(ctx context.Context, messages []Message, temperature float64) (content string, latency time.Duration, err error) {
	if c == nil {
		return "", 0, errors.New("LLM 客户端未配置")
	}
	if c.baseURL == "" || c.model == "" {
		return "", 0, errors.New("LLM 端点未配置")
	}
	if c.apiKey == "" {
		return "", 0, errors.New("LLM 凭据未配置")
	}
	deadline := time.Now().Add(TotalBudget)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	attempts := c.maxRetries + 1
	if attempts < 1 {
		attempts = 1
	}
	start := time.Now()
	for i := 0; i < attempts; i++ {
		if ctx.Err() != nil {
			return "", time.Since(start), ctx.Err()
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return "", time.Since(start), errors.New("生成总时长超出预算")
		}
		callTimeout := c.timeout
		if callTimeout > remaining {
			callTimeout = remaining
		}
		attemptStart := time.Now()
		out, _, callErr := c.doOnce(ctx, messages, temperature, callTimeout)
		latency = time.Since(start)
		if callErr == nil {
			return out, latency, nil
		}
		callErr = redactKey(callErr, c.apiKey)
		retryable := false
		var se *StatusError
		var ne *NetworkError
		if errors.As(callErr, &se) {
			retryable = se.Retryable
		} else if errors.As(callErr, &ne) {
			retryable = ctx.Err() == nil
		}
		if !retryable || i == attempts-1 {
			return "", latency, callErr
		}
		// Respect server Retry-After-ish small backoff; bounded by budget.
		backoff := time.Duration(300*(i+1)) * time.Millisecond
		if time.Until(deadline) < backoff+500*time.Millisecond {
			return "", latency, callErr
		}
		select {
		case <-ctx.Done():
			return "", latency, ctx.Err()
		case <-time.After(backoff):
		}
		_ = attemptStart
	}
	return "", latency, errors.New("LLM 调用失败")
}

func (c *Client) doOnce(ctx context.Context, messages []Message, temperature float64, timeout time.Duration) (string, error, error) {
	// Preserve caller cancellation while bounding this single call.
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	payload := chatRequest{Model: c.model, Messages: messages, Stream: false, Temperature: temperature}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", nil, err
	}
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, c.baseURL+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", nil, errors.New("构造请求失败")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.apiKey)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		if callCtx.Err() == context.DeadlineExceeded {
			return "", nil, errors.New("LLM 请求超时")
		}
		if ctx.Err() != nil {
			return "", nil, ctx.Err()
		}
		// Transport errors are summarised without the URL credentials (none exist).
		return "", nil, &NetworkError{Summary: SanitizeSummary(err.Error(), 120)}
	}
	defer resp.Body.Close()

	limited := io.LimitReader(resp.Body, MaxResponseBytes+1)
	raw, readErr := io.ReadAll(limited)
	if readErr != nil {
		return "", nil, fmt.Errorf("读取 LLM 响应失败: %s", SanitizeSummary(readErr.Error(), 100))
	}
	if len(raw) > MaxResponseBytes {
		return "", nil, errors.New("LLM 响应超过 256 KiB 上限")
	}
	if resp.StatusCode != http.StatusOK {
		summary := SanitizeSummary(string(raw), 160)
		se := &StatusError{
			StatusCode: resp.StatusCode,
			Summary:    summary,
			Retryable:  resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500,
		}
		return "", se, se
	}
	var parsed chatResponse
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", nil, errors.New("LLM 响应不是合法 JSON")
	}
	if parsed.Error != nil && parsed.Error.Message != "" {
		return "", nil, fmt.Errorf("LLM 返回错误: %s", SanitizeSummary(parsed.Error.Message, 120))
	}
	if len(parsed.Choices) == 0 {
		return "", nil, errors.New("LLM 响应缺少 choices")
	}
	choice := parsed.Choices[0]
	if choice.FinishReason == "length" {
		return "", nil, errors.New("LLM 响应被截断（finish_reason=length）")
	}
	content := strings.TrimSpace(choice.Message.Content)
	if content == "" {
		return "", nil, errors.New("LLM 响应内容为空")
	}
	if len(content) > MaxContentChars {
		return "", nil, errors.New("LLM 响应内容超过上限")
	}
	return content, nil, nil
}

// Probe performs a minimal chat call to verify endpoint + credential.
func (c *Client) Probe(ctx context.Context) (time.Duration, error) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	_, _, err := c.Complete(ctx, []Message{
		{Role: "system", Content: "Reply with the single word: ok"},
		{Role: "user", Content: "ping"},
	}, 0)
	return time.Since(start).Round(time.Millisecond), err
}

// ExtractJSONObject finds the first balanced JSON object in s, tolerating
// markdown code fences and leading prose. It returns the raw object bytes.
func ExtractJSONObject(s string) ([]byte, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, false
	}
	// Strip ```json fences if present.
	if strings.HasPrefix(s, "```") {
		if idx := strings.Index(s, "\n"); idx >= 0 {
			s = s[idx+1:]
		}
		if end := strings.LastIndex(s, "```"); end >= 0 {
			s = s[:end]
		}
		s = strings.TrimSpace(s)
	}
	start := strings.IndexByte(s, '{')
	if start < 0 {
		return nil, false
	}
	depth := 0
	inStr := false
	escaped := false
	for i := start; i < len(s); i++ {
		ch := s[i]
		if inStr {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				inStr = false
			}
			continue
		}
		switch ch {
		case '"':
			inStr = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return []byte(s[start : i+1]), true
			}
		}
	}
	return nil, false
}
