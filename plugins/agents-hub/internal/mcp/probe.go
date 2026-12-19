package mcp

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	toolsCacheFile = "mcp_tools_cache.json"

	probeProtocolVersion     = "2025-06-18"
	defaultHTTPProbeTimeout  = 15 * time.Second
	defaultStdioProbeTimeout = 20 * time.Second
	stdioProbeCloseWait      = 2 * time.Second
	stdioProbeBufSize        = 64 << 10
	maxProbeResponseBytes    = 8 << 20
	maxProbeStderrBytes      = 64 << 10
	maxProbeErrorBytes       = 600
	maxProbeListPages        = 100
	maxProbeTools            = 500
	maxProbeRedirects        = 5
)

var (
	bearerSecretRe = regexp.MustCompile(`(?i)(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	skSecretRe     = regexp.MustCompile(`sk-[A-Za-z0-9_-]{12,}`)
)

// Tool describes one tool discovered via MCP tools/list.
type Tool struct {
	Name        string         `json:"name"`
	Title       string         `json:"title,omitempty"`
	Description string         `json:"description,omitempty"`
	InputSchema map[string]any `json:"inputSchema,omitempty"`
}

// ProbeResult captures the outcome of probing one MCP server for its tools.
type ProbeResult struct {
	ServerID        string `json:"serverId"`
	Transport       string `json:"transport"`
	Status          string `json:"status"` // "ok" or "error"
	ProtocolVersion string `json:"protocolVersion,omitempty"`
	ServerName      string `json:"serverName,omitempty"`
	ServerVersion   string `json:"serverVersion,omitempty"`
	ToolCount       int    `json:"toolCount"`
	Tools           []Tool `json:"tools"`
	Error           string `json:"error,omitempty"`
	DurationMs      int64  `json:"durationMs"`
	ProbedAt        string `json:"probedAt"`
	ConfigHash      string `json:"configHash,omitempty"`
}

// ServerConfigHash returns a deterministic hash of the connection-relevant
// fields of srv so cached probe snapshots can be invalidated when edited.
func ServerConfigHash(srv Server) string {
	payload := struct {
		Transport string            `json:"transport"`
		Command   string            `json:"command,omitempty"`
		Args      []string          `json:"args,omitempty"`
		URL       string            `json:"url,omitempty"`
		Env       map[string]string `json:"env,omitempty"`
		Headers   map[string]string `json:"headers,omitempty"`
	}{
		Transport: strings.ToLower(strings.TrimSpace(srv.Transport)),
		Command:   strings.TrimSpace(srv.Command),
		Args:      trimArgs(srv.Args),
		URL:       strings.TrimSpace(srv.URL),
		Env:       srv.Env,
		Headers:   srv.Headers,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(raw)
	return "sha256:" + hex.EncodeToString(sum[:8])
}

// LoadToolCache reads cached MCP tool probe results from disk.
func (s *Store) LoadToolCache() (map[string]ProbeResult, error) {
	out := map[string]ProbeResult{}
	raw, err := os.ReadFile(s.path(toolsCacheFile))
	if err != nil {
		if os.IsNotExist(err) {
			return out, nil
		}
		return nil, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		// Corrupted cache should not break catalog listing; start clean.
		return map[string]ProbeResult{}, nil
	}
	if out == nil {
		out = map[string]ProbeResult{}
	}
	for id, res := range out {
		if res.Tools == nil {
			res.Tools = []Tool{}
			out[id] = res
		}
	}
	return out, nil
}

// SaveToolCache atomically writes the full tool probe cache.
func (s *Store) SaveToolCache(cache map[string]ProbeResult) error {
	if cache == nil {
		cache = map[string]ProbeResult{}
	}
	data, err := marshalIndent(cache)
	if err != nil {
		return err
	}
	return writeAtomic(s.path(toolsCacheFile), data, 0o600)
}

// SaveServerProbe updates one server's cached probe snapshot.
func (s *Store) SaveServerProbe(res ProbeResult) error {
	cache, err := s.LoadToolCache()
	if err != nil {
		return err
	}
	if res.Tools == nil {
		res.Tools = []Tool{}
	}
	cache[res.ServerID] = res
	return s.SaveToolCache(cache)
}

// DeleteServerProbe drops one server's cached probe snapshot if present.
func (s *Store) DeleteServerProbe(id string) error {
	cache, err := s.LoadToolCache()
	if err != nil {
		return err
	}
	if _, ok := cache[id]; !ok {
		return nil
	}
	delete(cache, id)
	return s.SaveToolCache(cache)
}

// ProbeServer connects to srv, completes the MCP initialize handshake and
// fetches all tools via tools/list. Errors are captured in ProbeResult.Error
// with secret values redacted.
func ProbeServer(ctx context.Context, srv Server, timeout time.Duration) ProbeResult {
	start := time.Now()
	transport := strings.ToLower(strings.TrimSpace(srv.Transport))
	if transport == "" {
		if strings.TrimSpace(srv.URL) != "" {
			transport = transportHTTP
		} else {
			transport = transportStdio
		}
	}
	res := ProbeResult{
		ServerID:   srv.ID,
		Transport:  transport,
		Tools:      []Tool{},
		ProbedAt:   time.Now().UTC().Format(time.RFC3339),
		ConfigHash: ServerConfigHash(srv),
	}

	if timeout <= 0 {
		if transport == transportStdio {
			timeout = defaultStdioProbeTimeout
		} else {
			timeout = defaultHTTPProbeTimeout
		}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var (
		meta  probeInitMeta
		tools []Tool
		err   error
	)
	switch transport {
	case transportStdio:
		meta, tools, err = probeStdio(probeCtx, srv)
	case transportHTTP:
		meta, tools, err = probeHTTPWithFallback(probeCtx, srv)
	case transportSSE:
		meta, tools, err = probeSSE(probeCtx, srv)
	default:
		err = fmt.Errorf("不支持的传输协议: %q", transport)
	}

	res.DurationMs = time.Since(start).Milliseconds()
	res.ProtocolVersion = meta.ProtocolVersion
	res.ServerName = meta.ServerName
	res.ServerVersion = meta.ServerVersion
	if err != nil {
		res.Status = "error"
		res.Error = redactProbeError(err.Error(), srv)
		return res
	}
	if tools == nil {
		tools = []Tool{}
	}
	sort.SliceStable(tools, func(i, j int) bool { return tools[i].Name < tools[j].Name })
	res.Status = "ok"
	res.Tools = tools
	res.ToolCount = len(tools)
	return res
}

type probeInitMeta struct {
	ProtocolVersion string
	ServerName      string
	ServerVersion   string
}

type probeRPCRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      *int64 `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type probeRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *probeRPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("json-rpc error %d: %s", e.Code, e.Message)
}

type probeRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *probeRPCError  `json:"error"`
}

type probeHTTPStatusError struct {
	Status int
	Body   string
}

func (e *probeHTTPStatusError) Error() string {
	msg := fmt.Sprintf("HTTP %d", e.Status)
	if detail := strings.TrimSpace(e.Body); detail != "" {
		if len(detail) > 200 {
			detail = detail[:200]
		}
		msg += ": " + detail
	}
	return msg
}

func probeInitParams() map[string]any {
	return map[string]any{
		"protocolVersion": probeProtocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "lwt-agents-hub", "version": "1.0.0"},
	}
}

func parseProbeInitMeta(raw []byte) probeInitMeta {
	var body struct {
		ProtocolVersion string `json:"protocolVersion"`
		ServerInfo      struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"serverInfo"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return probeInitMeta{}
	}
	return probeInitMeta{
		ProtocolVersion: sanitizeHeaderValue(body.ProtocolVersion, 64),
		ServerName:      strings.TrimSpace(body.ServerInfo.Name),
		ServerVersion:   strings.TrimSpace(body.ServerInfo.Version),
	}
}

func sanitizeHeaderValue(v string, maxLen int) string {
	v = strings.TrimSpace(v)
	if v == "" || len(v) > maxLen || strings.ContainsAny(v, "\r\n") {
		return ""
	}
	return v
}

func probeRPCIDMatches(raw json.RawMessage, want int64) bool {
	var n int64
	if err := json.Unmarshal(raw, &n); err == nil {
		return n == want
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s == strconv.FormatInt(want, 10)
	}
	return false
}

func matchProbeRPCResponse(raw []byte, wantID int64) (json.RawMessage, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, false, nil
	}
	if trimmed[0] == '[' {
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return nil, false, fmt.Errorf("invalid JSON-RPC batch response: %w", err)
		}
		for _, item := range items {
			res, matched, err := matchProbeRPCResponse(item, wantID)
			if err != nil || matched {
				return res, matched, err
			}
		}
		return nil, false, nil
	}
	var resp probeRPCResponse
	if err := json.Unmarshal(trimmed, &resp); err != nil {
		return nil, false, fmt.Errorf("invalid JSON-RPC response: %w", err)
	}
	if len(resp.ID) == 0 || !probeRPCIDMatches(resp.ID, wantID) {
		return nil, false, nil
	}
	if resp.Error != nil {
		return nil, true, resp.Error
	}
	return resp.Result, true, nil
}

func parseProbeToolsResult(raw []byte) ([]Tool, string, error) {
	var page struct {
		Tools []struct {
			Name        string         `json:"name"`
			Title       string         `json:"title"`
			Description string         `json:"description"`
			InputSchema map[string]any `json:"inputSchema"`
			Annotations struct {
				Title string `json:"title"`
			} `json:"annotations"`
		} `json:"tools"`
		NextCursor string `json:"nextCursor"`
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, "", fmt.Errorf("empty tools/list result")
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		return nil, "", fmt.Errorf("decode tools/list result: %w", err)
	}
	out := make([]Tool, 0, len(page.Tools))
	for _, t := range page.Tools {
		title := strings.TrimSpace(t.Title)
		if title == "" {
			title = strings.TrimSpace(t.Annotations.Title)
		}
		out = append(out, Tool{
			Name:        t.Name,
			Title:       title,
			Description: t.Description,
			InputSchema: t.InputSchema,
		})
	}
	return out, page.NextCursor, nil
}

func redactProbeError(msg string, srv Server) string {
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return "unknown error"
	}
	var secrets []string
	collect := func(m map[string]string) {
		for k, v := range m {
			v = strings.TrimSpace(v)
			if v == "" || v == redacted {
				continue
			}
			if isSecretKey(k) {
				secrets = append(secrets, v)
				for _, prefix := range []string{"Bearer ", "Basic ", "bearer ", "basic "} {
					if strings.HasPrefix(v, prefix) {
						tok := strings.TrimSpace(strings.TrimPrefix(v, prefix))
						if len(tok) >= 4 {
							secrets = append(secrets, tok)
						}
					}
				}
			}
		}
	}
	collect(srv.Env)
	collect(srv.Headers)
	sort.Slice(secrets, func(i, j int) bool { return len(secrets[i]) > len(secrets[j]) })
	for _, s := range secrets {
		if len(s) >= 4 {
			msg = strings.ReplaceAll(msg, s, redacted)
		}
	}
	msg = bearerSecretRe.ReplaceAllStringFunc(msg, func(m string) string {
		if idx := strings.IndexAny(m, " \t"); idx > 0 {
			return m[:idx+1] + redacted
		}
		return redacted
	})
	msg = skSecretRe.ReplaceAllString(msg, "sk-***")
	if len(msg) > maxProbeErrorBytes {
		msg = msg[:maxProbeErrorBytes] + "..."
	}
	return msg
}

func buildProbeHeaders(raw map[string]string) (http.Header, error) {
	headers := make(http.Header)
	for key, value := range raw {
		k := strings.TrimSpace(key)
		if k == "" || strings.ContainsAny(k, "\r\n:") || strings.ContainsAny(value, "\r\n") || strings.ContainsRune(value, 0) {
			return nil, fmt.Errorf("invalid HTTP header %q", key)
		}
		headers.Set(k, value)
	}
	return headers, nil
}

func validateProbeURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("无效的 MCP URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("MCP URL 仅支持 http/https")
	}
	return u, nil
}

func newProbeHTTPClient() *http.Client {
	return &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxProbeRedirects {
				return fmt.Errorf("重定向次数过多")
			}
			if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
				return fmt.Errorf("不支持的重定向协议: %s", req.URL.Scheme)
			}
			return nil
		},
	}
}

// ---------- Streamable HTTP (+ legacy SSE fallback) ----------

func probeHTTPWithFallback(ctx context.Context, srv Server) (probeInitMeta, []Tool, error) {
	meta, tools, err := probeStreamableHTTP(ctx, srv)
	if err == nil {
		return meta, tools, nil
	}
	// If the server rejected POST initialize in a way characteristic of a
	// legacy HTTP+SSE endpoint (e.g. GET /mcp/sse), retry with the SSE client.
	if shouldFallbackToSSE(err) && ctx.Err() == nil {
		sseMeta, sseTools, sseErr := probeSSE(ctx, srv)
		if sseErr == nil {
			return sseMeta, sseTools, nil
		}
		return probeInitMeta{}, nil, fmt.Errorf("%w (SSE fallback: %v)", err, sseErr)
	}
	return probeInitMeta{}, nil, err
}

func shouldFallbackToSSE(err error) bool {
	var hs *probeHTTPStatusError
	if errors.As(err, &hs) {
		switch hs.Status {
		case http.StatusBadRequest, http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotAcceptable, http.StatusUnsupportedMediaType:
			return true
		}
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "matching json-rpc response") ||
		strings.Contains(msg, "empty mcp http response") ||
		strings.Contains(msg, "invalid json-rpc")
}

func parseProbeSSEResponse(raw []byte, wantID int64) (json.RawMessage, error) {
	normalized := strings.ReplaceAll(string(raw), "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	var dataLines []string
	dispatch := func() (json.RawMessage, bool, error) {
		if len(dataLines) == 0 {
			return nil, false, nil
		}
		payload := strings.Join(dataLines, "\n")
		dataLines = dataLines[:0]
		res, matched, err := matchProbeRPCResponse([]byte(payload), wantID)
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
			val := strings.TrimPrefix(line, "data:")
			val = strings.TrimPrefix(val, " ")
			dataLines = append(dataLines, val)
		}
	}
	res, matched, err := dispatch()
	if err != nil {
		return nil, err
	}
	if matched {
		return res, nil
	}
	return nil, fmt.Errorf("SSE response did not contain a matching JSON-RPC response")
}

func probeStreamableHTTP(ctx context.Context, srv Server) (probeInitMeta, []Tool, error) {
	u, err := validateProbeURL(srv.URL)
	if err != nil {
		return probeInitMeta{}, nil, err
	}
	headers, err := buildProbeHeaders(srv.Headers)
	if err != nil {
		return probeInitMeta{}, nil, err
	}
	client := newProbeHTTPClient()
	var (
		nextID          int64
		sessionID       string
		protocolVersion string
	)
	defer func() {
		if sessionID == "" {
			return
		}
		delCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if req, derr := http.NewRequestWithContext(delCtx, http.MethodDelete, u.String(), nil); derr == nil {
			for k, vs := range headers {
				for _, v := range vs {
					req.Header.Add(k, v)
				}
			}
			req.Header.Set("Mcp-Session-Id", sessionID)
			if protocolVersion != "" {
				req.Header.Set("MCP-Protocol-Version", protocolVersion)
			}
			if resp, derr := client.Do(req); derr == nil {
				_ = resp.Body.Close()
			}
		}
	}()

	do := func(payload any, wantResponse bool, wantID int64) (json.RawMessage, error) {
		body, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		for k, vs := range headers {
			for _, v := range vs {
				req.Header.Add(k, v)
			}
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if sessionID != "" {
			req.Header.Set("Mcp-Session-Id", sessionID)
		}
		if protocolVersion != "" {
			req.Header.Set("MCP-Protocol-Version", protocolVersion)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if sid := sanitizeHeaderValue(resp.Header.Get("Mcp-Session-Id"), 256); sid != "" {
			sessionID = sid
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, maxProbeResponseBytes+1))
		if err != nil {
			return nil, err
		}
		if len(raw) > maxProbeResponseBytes {
			return nil, fmt.Errorf("MCP HTTP response exceeds %d bytes", maxProbeResponseBytes)
		}
		if !wantResponse {
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return nil, nil
			}
			return nil, &probeHTTPStatusError{Status: resp.StatusCode, Body: string(raw)}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, &probeHTTPStatusError{Status: resp.StatusCode, Body: string(raw)}
		}
		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		trimmed := bytes.TrimSpace(raw)
		if strings.Contains(ct, "text/event-stream") || bytes.HasPrefix(trimmed, []byte("data:")) || bytes.HasPrefix(trimmed, []byte("event:")) {
			return parseProbeSSEResponse(raw, wantID)
		}
		if len(trimmed) == 0 {
			return nil, fmt.Errorf("empty MCP HTTP response body")
		}
		result, matched, err := matchProbeRPCResponse(trimmed, wantID)
		if err != nil {
			return nil, err
		}
		if !matched {
			return nil, fmt.Errorf("MCP HTTP response did not contain a matching JSON-RPC response")
		}
		return result, nil
	}

	rpc := func(method string, params any) (json.RawMessage, error) {
		nextID++
		id := nextID
		return do(probeRPCRequest{JSONRPC: "2.0", ID: &id, Method: method, Params: params}, true, id)
	}

	initRaw, err := rpc("initialize", probeInitParams())
	if err != nil {
		return probeInitMeta{}, nil, fmt.Errorf("initialize: %w", err)
	}
	meta := parseProbeInitMeta(initRaw)
	protocolVersion = meta.ProtocolVersion
	if _, err := do(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, false, 0); err != nil {
		return meta, nil, fmt.Errorf("notifications/initialized: %w", err)
	}

	tools, err := listAllProbeTools(rpc)
	if err != nil {
		return meta, nil, err
	}
	return meta, tools, nil
}

// ---------- Legacy HTTP+SSE transport ----------

type sseEvent struct {
	event string
	data  string
}

func probeSSE(ctx context.Context, srv Server) (probeInitMeta, []Tool, error) {
	baseURL, err := validateProbeURL(srv.URL)
	if err != nil {
		return probeInitMeta{}, nil, err
	}
	headers, err := buildProbeHeaders(srv.Headers)
	if err != nil {
		return probeInitMeta{}, nil, err
	}
	client := newProbeHTTPClient()

	getReq, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL.String(), nil)
	if err != nil {
		return probeInitMeta{}, nil, err
	}
	for k, vs := range headers {
		for _, v := range vs {
			getReq.Header.Add(k, v)
		}
	}
	getReq.Header.Set("Accept", "text/event-stream")

	sseResp, err := client.Do(getReq)
	if err != nil {
		return probeInitMeta{}, nil, fmt.Errorf("SSE connect: %w", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode < 200 || sseResp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(sseResp.Body, 512))
		return probeInitMeta{}, nil, &probeHTTPStatusError{Status: sseResp.StatusCode, Body: string(body)}
	}

	events := make(chan sseEvent, 32)
	streamErr := make(chan error, 1)
	go func() {
		defer close(events)
		br := bufio.NewReaderSize(sseResp.Body, stdioProbeBufSize)
		var curEvent string
		var dataLines []string
		emit := func() bool {
			if len(dataLines) == 0 {
				curEvent = ""
				return true
			}
			ev := sseEvent{event: curEvent, data: strings.Join(dataLines, "\n")}
			curEvent = ""
			dataLines = dataLines[:0]
			select {
			case events <- ev:
				return true
			case <-ctx.Done():
				return false
			}
		}
		for {
			lineBytes, rerr := readBoundedLine(br, maxProbeResponseBytes)
			line := strings.TrimRight(string(lineBytes), "\r\n")
			if line == "" {
				if !emit() {
					return
				}
			} else if strings.HasPrefix(line, ":") {
				// comment / keepalive
			} else if strings.HasPrefix(line, "event:") {
				curEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				val := strings.TrimPrefix(line, "data:")
				val = strings.TrimPrefix(val, " ")
				dataLines = append(dataLines, val)
			}
			if rerr != nil {
				if len(dataLines) > 0 {
					emit()
				}
				if !errors.Is(rerr, io.EOF) {
					streamErr <- rerr
				}
				return
			}
		}
	}()

	// Wait for the server's endpoint event.
	var endpointURL *url.URL
	for endpointURL == nil {
		select {
		case ev, ok := <-events:
			if !ok {
				select {
				case serr := <-streamErr:
					return probeInitMeta{}, nil, fmt.Errorf("SSE stream closed before endpoint: %w", serr)
				default:
					return probeInitMeta{}, nil, fmt.Errorf("SSE stream closed before endpoint event")
				}
			}
			if ev.event == "endpoint" {
				rawEP := strings.TrimSpace(ev.data)
				rel, perr := url.Parse(rawEP)
				if perr != nil || rawEP == "" {
					return probeInitMeta{}, nil, fmt.Errorf("invalid SSE endpoint URL: %q", rawEP)
				}
				resolved := baseURL.ResolveReference(rel)
				if resolved.Scheme != "http" && resolved.Scheme != "https" || resolved.Host == "" {
					return probeInitMeta{}, nil, fmt.Errorf("unsupported SSE endpoint URL scheme")
				}
				endpointURL = resolved
			}
		case <-ctx.Done():
			return probeInitMeta{}, nil, fmt.Errorf("等待 SSE endpoint 超时: %w", ctx.Err())
		}
	}

	var nextID int64
	post := func(payload any, wantResponse bool, wantID int64) (json.RawMessage, error) {
		body, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL.String(), bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		for k, vs := range headers {
			for _, v := range vs {
				req.Header.Add(k, v)
			}
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(resp.Body, maxProbeResponseBytes+1))
		if err != nil {
			return nil, err
		}
		if len(raw) > maxProbeResponseBytes {
			return nil, fmt.Errorf("SSE POST response exceeds %d bytes", maxProbeResponseBytes)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, &probeHTTPStatusError{Status: resp.StatusCode, Body: string(raw)}
		}
		if !wantResponse {
			return nil, nil
		}
		// Some hybrid servers answer directly in the POST body.
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 {
			ct := strings.ToLower(resp.Header.Get("Content-Type"))
			if strings.Contains(ct, "text/event-stream") || bytes.HasPrefix(trimmed, []byte("data:")) || bytes.HasPrefix(trimmed, []byte("event:")) {
				if res, perr := parseProbeSSEResponse(raw, wantID); perr == nil {
					return res, nil
				}
			} else if res, matched, perr := matchProbeRPCResponse(trimmed, wantID); perr != nil {
				return nil, perr
			} else if matched {
				return res, nil
			}
		}
		// Otherwise wait for the response event on the GET SSE stream.
		for {
			select {
			case ev, ok := <-events:
				if !ok {
					select {
					case serr := <-streamErr:
						return nil, fmt.Errorf("SSE stream closed: %w", serr)
					default:
						return nil, fmt.Errorf("SSE stream closed before JSON-RPC response")
					}
				}
				if ev.event != "" && ev.event != "message" {
					continue
				}
				res, matched, merr := matchProbeRPCResponse([]byte(ev.data), wantID)
				if merr != nil {
					return nil, merr
				}
				if matched {
					return res, nil
				}
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
	}

	rpc := func(method string, params any) (json.RawMessage, error) {
		nextID++
		id := nextID
		return post(probeRPCRequest{JSONRPC: "2.0", ID: &id, Method: method, Params: params}, true, id)
	}

	initRaw, err := rpc("initialize", probeInitParams())
	if err != nil {
		return probeInitMeta{}, nil, fmt.Errorf("initialize: %w", err)
	}
	meta := parseProbeInitMeta(initRaw)
	if _, err := post(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, false, 0); err != nil {
		return meta, nil, fmt.Errorf("notifications/initialized: %w", err)
	}
	tools, err := listAllProbeTools(rpc)
	if err != nil {
		return meta, nil, err
	}
	return meta, tools, nil
}

// ---------- stdio transport ----------

type probeLimitedBuffer struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	limit int
}

func (b *probeLimitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if remain := b.limit - b.buf.Len(); remain > 0 {
		if len(p) > remain {
			b.buf.Write(p[:remain])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}

func (b *probeLimitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type probeIncomingMsg struct {
	line []byte
	err  error
}

func probeStdio(ctx context.Context, srv Server) (probeInitMeta, []Tool, error) {
	command := strings.TrimSpace(srv.Command)
	if command == "" {
		return probeInitMeta{}, nil, fmt.Errorf("stdio command 不能为空")
	}
	if strings.ContainsRune(command, 0) {
		return probeInitMeta{}, nil, fmt.Errorf("stdio command 含非法 NUL 字符")
	}
	for _, a := range srv.Args {
		if strings.ContainsRune(a, 0) {
			return probeInitMeta{}, nil, fmt.Errorf("stdio 参数含非法 NUL 字符")
		}
	}

	cmd := exec.Command(command, srv.Args...)
	cmd.Env = buildProbeEnv(srv.Env)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return probeInitMeta{}, nil, fmt.Errorf("stdio stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return probeInitMeta{}, nil, fmt.Errorf("stdio stdout pipe: %w", err)
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		return probeInitMeta{}, nil, fmt.Errorf("stdio stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return probeInitMeta{}, nil, fmt.Errorf("启动 stdio 进程失败: %w", err)
	}

	stderrBuf := &probeLimitedBuffer{limit: maxProbeStderrBytes}
	waitCh := make(chan error, 1)
	done := make(chan struct{})
	incoming := make(chan probeIncomingMsg, 8)

	go func() { waitCh <- cmd.Wait() }()
	go func() { _, _ = io.Copy(stderrBuf, stderrPipe) }()
	go func() {
		br := bufio.NewReaderSize(stdout, stdioProbeBufSize)
		for {
			line, rerr := readBoundedLine(br, maxProbeResponseBytes)
			if len(bytes.TrimSpace(line)) > 0 {
				select {
				case incoming <- probeIncomingMsg{line: line}:
				case <-done:
					return
				}
			}
			if rerr != nil {
				select {
				case incoming <- probeIncomingMsg{err: rerr}:
				case <-done:
				}
				return
			}
		}
	}()

	defer func() {
		close(done)
		_ = stdin.Close()
		if cmd.Process != nil {
			select {
			case <-waitCh:
			case <-time.After(stdioProbeCloseWait):
				_ = cmd.Process.Kill()
				select {
				case <-waitCh:
				case <-time.After(stdioProbeCloseWait):
				}
			}
		}
	}()

	exitDetail := func() string {
		detail := strings.TrimSpace(stderrBuf.String())
		if detail != "" {
			if len(detail) > 400 {
				detail = detail[:400]
			}
			return "进程已退出: " + detail
		}
		return "进程已退出"
	}

	var nextID int64
	rpc := func(method string, params any) (json.RawMessage, error) {
		nextID++
		id := nextID
		req := probeRPCRequest{JSONRPC: "2.0", ID: &id, Method: method, Params: params}
		line, err := json.Marshal(req)
		if err != nil {
			return nil, err
		}
		if _, err := stdin.Write(append(line, '\n')); err != nil {
			return nil, fmt.Errorf("%s 写入失败: %w (%s)", method, err, exitDetail())
		}
		for {
			select {
			case msg := <-incoming:
				if msg.err != nil {
					if errors.Is(msg.err, io.EOF) {
						return nil, fmt.Errorf("%s: %s", method, exitDetail())
					}
					return nil, fmt.Errorf("读取响应失败: %w", msg.err)
				}
				result, matched, merr := matchProbeRPCResponse(msg.line, id)
				if merr != nil {
					return nil, merr
				}
				if matched {
					return result, nil
				}
			case <-ctx.Done():
				return nil, fmt.Errorf("%s 超时: %w", method, ctx.Err())
			}
		}
	}

	initRaw, err := rpc("initialize", probeInitParams())
	if err != nil {
		return probeInitMeta{}, nil, fmt.Errorf("initialize: %w", err)
	}
	meta := parseProbeInitMeta(initRaw)

	notif, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"})
	if err != nil {
		return meta, nil, err
	}
	if _, err := stdin.Write(append(notif, '\n')); err != nil {
		return meta, nil, fmt.Errorf("notifications/initialized 写入失败: %w (%s)", err, exitDetail())
	}

	tools, err := listAllProbeTools(rpc)
	if err != nil {
		return meta, nil, err
	}
	return meta, tools, nil
}

func readBoundedLine(br *bufio.Reader, max int) ([]byte, error) {
	var out []byte
	for {
		frag, err := br.ReadSlice('\n')
		if len(out)+len(frag) > max {
			return nil, fmt.Errorf("MCP response exceeds %d bytes", max)
		}
		out = append(out, frag...)
		if err == nil {
			return out, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if len(out) > 0 && errors.Is(err, io.EOF) {
			return out, nil
		}
		return out, err
	}
}

func buildProbeEnv(extra map[string]string) []string {
	whitelist := []string{
		"PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP",
		"USERPROFILE", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC",
		"NODE_PATH", "NPM_CONFIG_CACHE", "XDG_CACHE_HOME", "HTTPS_PROXY",
		"HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy",
	}
	values := make(map[string]string, len(whitelist)+len(extra))
	for _, key := range whitelist {
		if v, ok := os.LookupEnv(key); ok && v != "" && !strings.ContainsRune(v, 0) {
			values[key] = v
		}
	}
	for key, value := range extra {
		if !validProbeEnvKey(key) || strings.ContainsRune(value, 0) || strings.ContainsAny(key, "=") {
			continue
		}
		values[key] = value
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, key := range keys {
		out = append(out, key+"="+values[key])
	}
	return out
}

func validProbeEnvKey(key string) bool {
	if key == "" || !((key[0] >= 'A' && key[0] <= 'Z') || (key[0] >= 'a' && key[0] <= 'z') || key[0] == '_') {
		return false
	}
	for i := 1; i < len(key); i++ {
		ch := key[i]
		if (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' {
			continue
		}
		return false
	}
	return true
}

func listAllProbeTools(rpc func(method string, params any) (json.RawMessage, error)) ([]Tool, error) {
	var all []Tool
	cursor := ""
	for page := 0; page < maxProbeListPages; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		raw, err := rpc("tools/list", params)
		if err != nil {
			return nil, fmt.Errorf("tools/list: %w", err)
		}
		tools, next, err := parseProbeToolsResult(raw)
		if err != nil {
			return nil, fmt.Errorf("tools/list: %w", err)
		}
		all = append(all, tools...)
		if len(all) > maxProbeTools {
			return all[:maxProbeTools], nil
		}
		if next == "" || next == cursor {
			break
		}
		cursor = next
	}
	return all, nil
}
