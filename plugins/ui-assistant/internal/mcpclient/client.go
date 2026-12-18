// Package mcpclient implements a minimal stdlib-only MCP (Model Context
// Protocol) client supporting stdio and Streamable HTTP transports.
package mcpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"linuxwebtool.local/ui-assistant/internal/policy"
)

const (
	// ProtocolVersion is the MCP protocol version offered during initialize.
	ProtocolVersion = "2025-06-18"
	// MaxResponseBytes bounds a single stdio line or total HTTP response body.
	MaxResponseBytes = 8 << 20
	// MaxStderrBytes bounds retained stdio stderr diagnostics.
	MaxStderrBytes = 64 << 10

	maxListPages   = 100
	maxToolsListed = 500
)

// ErrUnsupportedTransport reports a transport that Phase 1 does not implement
// (for example legacy SSE).
var ErrUnsupportedTransport = errors.New("unsupported MCP transport")

// Error is a coded MCP client error with a redacted message.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if e.Code == "" {
		return e.Message
	}
	return e.Code + ": " + e.Message
}

// Tool is a tool discovered via tools/list. All metadata is untrusted.
type Tool struct {
	Name        string
	Title       string
	Description string
	InputSchema map[string]any
}

// Result is the decoded result of tools/call.
type Result struct {
	Content           []map[string]any `json:"content,omitempty"`
	StructuredContent any              `json:"structuredContent,omitempty"`
	IsError           bool             `json:"isError,omitempty"`
	Raw               json.RawMessage  `json:"-"`
}

// ErrorText joins text content items into a redacted error description.
func (r Result) ErrorText() string {
	parts := make([]string, 0, len(r.Content))
	for _, item := range r.Content {
		if item == nil {
			continue
		}
		typ, _ := item["type"].(string)
		if typ != "" && typ != "text" {
			continue
		}
		text, _ := item["text"].(string)
		if strings.TrimSpace(text) == "" {
			continue
		}
		parts = append(parts, text)
	}
	if len(parts) == 0 {
		return ""
	}
	s := policy.RedactString(strings.Join(parts, "\n"))
	if len(s) > 500 {
		s = s[:500]
	}
	return s
}

// Config configures one MCP client connection.
type Config struct {
	ID            string
	Transport     string
	Command       string
	Args          []string
	URL           string
	Env           map[string]string
	Headers       map[string]string
	AllowLoopback bool
}

// Client is one MCP server connection.
type Client interface {
	ListTools(ctx context.Context) ([]Tool, error)
	CallTool(ctx context.Context, name string, args map[string]any) (Result, error)
	Close() error
}

// NewClient constructs a client for the requested transport.
func NewClient(cfg Config) (Client, error) {
	transport := strings.ToLower(strings.TrimSpace(cfg.Transport))
	switch transport {
	case "stdio":
		return newStdioClient(cfg)
	case "http":
		return newHTTPClient(cfg)
	case "sse":
		return nil, fmt.Errorf("%w: transport %q is not supported in Phase 1", ErrUnsupportedTransport, transport)
	default:
		return nil, fmt.Errorf("%w: transport %q", ErrUnsupportedTransport, cfg.Transport)
	}
}

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      *int64 `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (e *rpcError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("json-rpc error %d: %s", e.Code, policy.RedactString(e.Message))
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *rpcError       `json:"error"`
}

func initParams() map[string]any {
	return map[string]any{
		"protocolVersion": ProtocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "ui-assistant", "version": "0.1.0"},
	}
}

func rpcIDMatches(raw json.RawMessage, want int64) bool {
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

func matchRPCResponse(raw []byte, wantID int64) (json.RawMessage, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, false, nil
	}
	if trimmed[0] == '[' {
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return nil, false, fmt.Errorf("invalid JSON-RPC response: %w", err)
		}
		for _, item := range items {
			res, matched, err := matchRPCResponse(item, wantID)
			if err != nil || matched {
				return res, matched, err
			}
		}
		return nil, false, nil
	}
	var resp rpcResponse
	if err := json.Unmarshal(trimmed, &resp); err != nil {
		return nil, false, fmt.Errorf("invalid JSON-RPC response: %w", err)
	}
	if len(resp.ID) == 0 || !rpcIDMatches(resp.ID, wantID) {
		return nil, false, nil
	}
	if resp.Error != nil {
		return nil, true, resp.Error
	}
	return resp.Result, true, nil
}

func parseToolsResult(raw []byte) ([]Tool, string, error) {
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

func parseCallResult(raw []byte) (Result, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return Result{Raw: json.RawMessage(`{}`)}, nil
	}
	var res Result
	if err := json.Unmarshal(trimmed, &res); err != nil {
		return Result{}, fmt.Errorf("decode tools/call result: %w", err)
	}
	res.Raw = append(json.RawMessage(nil), trimmed...)
	return res, nil
}

func contextOrBackground(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}
