package mcpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"

	"linuxwebtool.local/ui-assistant/internal/netguard"
	"linuxwebtool.local/ui-assistant/internal/policy"
)

type httpClient struct {
	cfg             Config
	mu              sync.Mutex
	url             string
	headers         http.Header
	http            *http.Client
	nextID          int64
	sessionID       string
	protocolVersion string
	initDone        bool
}

func newHTTPClient(cfg Config) (*httpClient, error) {
	u, err := netguard.ValidateBaseURL(cfg.URL, cfg.AllowLoopback)
	if err != nil {
		return nil, &Error{Code: "MCP_INVALID_URL", Message: err.Error()}
	}
	headers := make(http.Header)
	for key, value := range cfg.Headers {
		if strings.TrimSpace(key) == "" || strings.ContainsAny(key, "\r\n:") || strings.ContainsAny(value, "\r\n") || strings.ContainsRune(value, 0) {
			return nil, &Error{Code: "MCP_INVALID_CONFIG", Message: "invalid HTTP header"}
		}
		headers.Set(key, value)
	}
	return &httpClient{
		cfg:     cfg,
		url:     u.String(),
		headers: headers,
		http:    netguard.NewSafeHTTPClient(cfg.AllowLoopback, 0),
	}, nil
}

func (c *httpClient) notifyLocked(ctx context.Context, method string, params any) error {
	payload := map[string]any{"jsonrpc": "2.0", "method": method}
	if params != nil {
		payload["params"] = params
	}
	_, err := c.doLocked(ctx, payload, false, 0)
	return err
}

func (c *httpClient) requestLocked(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.nextID++
	id := c.nextID
	req := rpcRequest{JSONRPC: "2.0", ID: &id, Method: method, Params: params}
	return c.doLocked(ctx, req, true, id)
}

func (c *httpClient) doLocked(ctx context.Context, payload any, wantResponse bool, wantID int64) (json.RawMessage, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url, bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("MCP HTTP request: %w", err)
	}
	for key, values := range c.headers {
		for _, value := range values {
			req.Header.Add(key, value)
		}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if c.sessionID != "" {
		req.Header.Set("Mcp-Session-Id", c.sessionID)
	}
	if c.protocolVersion != "" {
		req.Header.Set("MCP-Protocol-Version", c.protocolVersion)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		return nil, &Error{Code: "MCP_HTTP_ERROR", Message: policy.RedactString(err.Error())}
	}
	defer resp.Body.Close()
	if sid := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id")); sid != "" && len(sid) <= 256 && !strings.ContainsAny(sid, "\r\n") {
		c.sessionID = sid
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read MCP HTTP response: %w", err)
	}
	if len(raw) > MaxResponseBytes {
		return nil, &Error{Code: "MCP_RESPONSE_TOO_LARGE", Message: fmt.Sprintf("MCP HTTP response exceeds %d bytes", MaxResponseBytes)}
	}
	if !wantResponse {
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return nil, nil
		}
		return nil, &Error{Code: "MCP_HTTP_STATUS", Message: fmt.Sprintf("MCP HTTP status %d", resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := policy.RedactString(strings.TrimSpace(string(raw)))
		if len(detail) > 200 {
			detail = detail[:200]
		}
		msg := fmt.Sprintf("MCP HTTP status %d", resp.StatusCode)
		if detail != "" {
			msg += ": " + detail
		}
		return nil, &Error{Code: "MCP_HTTP_STATUS", Message: msg}
	}
	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	trimmed := bytes.TrimSpace(raw)
	if strings.Contains(contentType, "text/event-stream") ||
		bytes.HasPrefix(trimmed, []byte("data:")) || bytes.HasPrefix(trimmed, []byte("event:")) {
		return parseSSEResponse(raw, wantID)
	}
	if len(trimmed) == 0 {
		return nil, &Error{Code: "MCP_EMPTY_RESPONSE", Message: "MCP HTTP response body is empty"}
	}
	result, matched, err := matchRPCResponse(trimmed, wantID)
	if err != nil {
		return nil, err
	}
	if !matched {
		return nil, &Error{Code: "MCP_PROTOCOL_ERROR", Message: "MCP HTTP response did not contain a matching JSON-RPC response"}
	}
	return result, nil
}

func parseSSEResponse(raw []byte, wantID int64) (json.RawMessage, error) {
	normalized := strings.ReplaceAll(string(raw), "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	var dataLines []string
	dispatch := func() (json.RawMessage, bool, error) {
		if len(dataLines) == 0 {
			return nil, false, nil
		}
		payload := strings.Join(dataLines, "\n")
		dataLines = dataLines[:0]
		res, matched, err := matchRPCResponse([]byte(payload), wantID)
		if err != nil || matched {
			return res, matched, err
		}
		return nil, false, nil
	}
	for _, line := range lines {
		if line == "" {
			res, matched, err := dispatch()
			if err != nil {
				return nil, err
			}
			if matched {
				return res, nil
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if strings.HasPrefix(line, "data:") {
			value := strings.TrimPrefix(line, "data:")
			value = strings.TrimPrefix(value, " ")
			dataLines = append(dataLines, value)
		}
	}
	res, matched, err := dispatch()
	if err != nil {
		return nil, err
	}
	if matched {
		return res, nil
	}
	return nil, &Error{Code: "MCP_PROTOCOL_ERROR", Message: "MCP SSE response did not contain a matching JSON-RPC response"}
}

func (c *httpClient) ensureInitLocked(ctx context.Context) error {
	if c.initDone {
		return nil
	}
	raw, err := c.requestLocked(ctx, "initialize", initParams())
	if err != nil {
		return fmt.Errorf("initialize: %w", err)
	}
	var meta struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if err := json.Unmarshal(raw, &meta); err == nil {
		if v := strings.TrimSpace(meta.ProtocolVersion); v != "" && len(v) <= 64 && !strings.ContainsAny(v, "\r\n") {
			c.protocolVersion = v
		}
	}
	if err := c.notifyLocked(ctx, "notifications/initialized", nil); err != nil {
		return fmt.Errorf("initialize: %w", err)
	}
	c.initDone = true
	return nil
}

func (c *httpClient) ListTools(ctx context.Context) ([]Tool, error) {
	ctx = contextOrBackground(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ensureInitLocked(ctx); err != nil {
		return nil, err
	}
	var all []Tool
	cursor := ""
	for page := 0; page < maxListPages; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		raw, err := c.requestLocked(ctx, "tools/list", params)
		if err != nil {
			return nil, fmt.Errorf("tools/list: %w", err)
		}
		tools, next, err := parseToolsResult(raw)
		if err != nil {
			return nil, fmt.Errorf("tools/list: %w", err)
		}
		all = append(all, tools...)
		if len(all) > maxToolsListed {
			return all[:maxToolsListed], nil
		}
		if next == "" || next == cursor {
			break
		}
		cursor = next
	}
	return all, nil
}

func (c *httpClient) CallTool(ctx context.Context, name string, args map[string]any) (Result, error) {
	ctx = contextOrBackground(ctx)
	if strings.TrimSpace(name) == "" {
		return Result{}, &Error{Code: "MCP_INVALID_CONFIG", Message: "tool name is required"}
	}
	if args == nil {
		args = map[string]any{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ensureInitLocked(ctx); err != nil {
		return Result{}, err
	}
	raw, err := c.requestLocked(ctx, "tools/call", map[string]any{"name": name, "arguments": args})
	if err != nil {
		return Result{}, fmt.Errorf("tools/call: %w", err)
	}
	res, err := parseCallResult(raw)
	if err != nil {
		return Result{}, fmt.Errorf("tools/call: %w", err)
	}
	return res, nil
}

func (c *httpClient) Close() error {
	if c.http != nil {
		if tr, ok := c.http.Transport.(*http.Transport); ok {
			tr.CloseIdleConnections()
		}
	}
	return nil
}
