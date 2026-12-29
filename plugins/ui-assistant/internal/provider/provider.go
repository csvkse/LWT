package provider

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/ui-assistant/internal/attachments"
	"linuxwebtool.local/ui-assistant/internal/netguard"
	"linuxwebtool.local/ui-assistant/internal/policy"
)

// ToolCall is an OpenAI-style function tool call.
type ToolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"`
	Function FunctionCall `json:"function"`
}

// FunctionCall carries the tool name and raw JSON argument string.
type FunctionCall struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ImageURL is the OpenAI wire shape for an image part.
type ImageURL struct {
	URL string `json:"url"`
}

// ContentPart is an OpenAI-style multimodal content part. Only "text" and
// "image_url" are supported; image URLs must be base64 data URLs.
type ContentPart struct {
	Type     string    `json:"type"`
	Text     string    `json:"text,omitempty"`
	ImageURL *ImageURL `json:"image_url,omitempty"`
	Name     string    `json:"-"`
}

// AttachmentMeta is the metadata-only attachment projection persisted in
// history and transcripts (it never carries base64 image payloads).
type AttachmentMeta struct {
	ID         string `json:"id,omitempty"`
	Name       string `json:"name,omitempty"`
	Kind       string `json:"kind,omitempty"`
	Mime       string `json:"mime,omitempty"`
	Size       int    `json:"size,omitempty"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
	PreviewURL string `json:"previewUrl,omitempty"`
	Truncated  bool   `json:"truncated,omitempty"`
}

// Message is one conversation message.
type Message struct {
	Role        string           `json:"role"`
	Content     string           `json:"content"`
	Parts       []ContentPart    `json:"parts,omitempty"`
	Attachments []AttachmentMeta `json:"attachments,omitempty"`
	ToolCalls   []ToolCall       `json:"tool_calls,omitempty"`
	ToolCallID  string           `json:"tool_call_id,omitempty"`
	Name        string           `json:"name,omitempty"`
}

func messageHasImage(parts []ContentPart) bool {
	for _, p := range parts {
		if p.Type == "image_url" {
			return true
		}
	}
	return false
}

// wireContent converts a Message into the OpenAI wire content value. Without
// images it stays a plain string (100% backward compatible); with images it
// emits the standard multimodal content array and validates every data URL.
func wireContent(m Message) (any, error) {
	if !messageHasImage(m.Parts) {
		if m.Content != "" {
			return m.Content, nil
		}
		var texts []string
		for _, p := range m.Parts {
			if p.Type == "text" && p.Text != "" {
				texts = append(texts, p.Text)
			}
		}
		return strings.Join(texts, "\n"), nil
	}
	if m.Role != "user" {
		return nil, errors.New("image parts are only allowed on user messages")
	}
	parts := make([]ContentPart, 0, len(m.Parts)+1)
	textAdded := false
	for _, p := range m.Parts {
		switch p.Type {
		case "text":
			if p.Text != "" {
				parts = append(parts, ContentPart{Type: "text", Text: p.Text})
				textAdded = true
			}
		case "image_url":
			if p.ImageURL == nil || strings.TrimSpace(p.ImageURL.URL) == "" {
				return nil, errors.New("invalid image_url part: url is required")
			}
			if _, _, err := attachments.ParseDataURL(p.ImageURL.URL); err != nil {
				return nil, fmt.Errorf("invalid image_url part: %w", err)
			}
			parts = append(parts, ContentPart{Type: "image_url", ImageURL: &ImageURL{URL: p.ImageURL.URL}})
		default:
			return nil, fmt.Errorf("unsupported content part type %q", p.Type)
		}
	}
	if !textAdded && m.Content != "" {
		parts = append([]ContentPart{{Type: "text", Text: m.Content}}, parts...)
	}
	if len(parts) == 0 {
		// image parts were all rejected above; defensive fallback.
		return m.Content, nil
	}
	return parts, nil
}

// ChatRequest is the protocol-neutral model request.
type ChatRequest struct {
	Model           string
	Messages        []Message
	Tools           []map[string]any
	Temperature     float64
	MaxTokens       int
	TopP            float64
	ReasoningEffort string
}

// Usage is the token accounting reported by the upstream model.
type Usage struct {
	PromptTokens     int `json:"promptTokens"`
	CompletionTokens int `json:"completionTokens"`
	TotalTokens      int `json:"totalTokens"`
}

// ChatResponse is the assembled model response.
type ChatResponse struct {
	Content      string
	Reasoning    string
	ToolCalls    []ToolCall
	FinishReason string
	Usage        Usage
}

// StreamCallbacks receives incremental content and reasoning deltas.
type StreamCallbacks struct {
	OnDelta     func(string)
	OnReasoning func(string)
}

// Provider abstracts an LLM backend. Phase 1 ships OpenAI-compatible SSE.
type Provider interface {
	Stream(ctx context.Context, req ChatRequest, onDelta func(string)) (ChatResponse, error)
}

// ReasoningProvider is an optional provider extension that streams reasoning deltas.
type ReasoningProvider interface {
	StreamEvents(ctx context.Context, req ChatRequest, cb StreamCallbacks) (ChatResponse, error)
}

// APIError is a sanitized provider failure (never includes credentials).
type APIError struct {
	StatusCode int
	Message    string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("provider status %d: %s", e.StatusCode, e.Message)
}

// Options configures the OpenAI-compatible client.
type Options struct {
	BaseURL       string
	APIKey        string
	AllowLoopback bool
	Timeout       time.Duration
	MaxRetries    int
}

// OpenAIClient calls POST {baseUrl}/chat/completions with SSE streaming.
type OpenAIClient struct {
	baseURL    string
	apiKey     string
	client     *http.Client
	maxRetries int
}

// NewOpenAI validates baseUrl and constructs an SSRF-safe client.
func NewOpenAI(opts Options) (*OpenAIClient, error) {
	if _, err := netguard.ValidateBaseURL(opts.BaseURL, opts.AllowLoopback); err != nil {
		return nil, err
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 60 * time.Second
	}
	if opts.MaxRetries < 0 {
		opts.MaxRetries = 0
	}
	if opts.MaxRetries > 3 {
		opts.MaxRetries = 3
	}
	return &OpenAIClient{
		baseURL:    strings.TrimRight(opts.BaseURL, "/"),
		apiKey:     opts.APIKey,
		client:     netguard.NewSafeHTTPClient(opts.AllowLoopback, opts.Timeout),
		maxRetries: opts.MaxRetries,
	}, nil
}

type wireStreamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

type wireRequest struct {
	Model           string             `json:"model"`
	Messages        []wireMessage      `json:"messages"`
	Tools           []map[string]any   `json:"tools,omitempty"`
	Temperature     float64            `json:"temperature"`
	MaxTokens       int                `json:"max_tokens,omitempty"`
	TopP            float64            `json:"top_p,omitempty"`
	ReasoningEffort string             `json:"reasoning_effort,omitempty"`
	Stream          bool               `json:"stream"`
	StreamOptions   *wireStreamOptions `json:"stream_options,omitempty"`
}

type wireMessage struct {
	Role       string     `json:"role"`
	Content    any        `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
	Name       string     `json:"name,omitempty"`
}

// toolNameMap translates dotted internal tool names (e.g. "ui.get_route") to
// OpenAI-safe wire names ("ui_get_route") and back. Strict OpenAI-compatible
// upstreams reject function names outside [A-Za-z0-9_-].
type toolNameMap struct {
	fwd map[string]string
	rev map[string]string
}

func newToolNameMap() *toolNameMap {
	return &toolNameMap{fwd: map[string]string{}, rev: map[string]string{}}
}

func sanitizeWireToolName(name string) string {
	var b strings.Builder
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := b.String()
	if out == "" {
		out = "tool"
	}
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

func (m *toolNameMap) wire(orig string) string {
	if orig == "" {
		return orig
	}
	if w, ok := m.fwd[orig]; ok {
		return w
	}
	w := sanitizeWireToolName(orig)
	if other, ok := m.rev[w]; ok && other != orig {
		base := w
		for i := 2; ; i++ {
			suffix := fmt.Sprintf("_%d", i)
			trimmed := base
			if len(trimmed)+len(suffix) > 64 {
				trimmed = trimmed[:64-len(suffix)]
			}
			cand := trimmed + suffix
			if _, used := m.rev[cand]; !used {
				w = cand
				break
			}
		}
	}
	m.fwd[orig] = w
	m.rev[w] = orig
	return w
}

func (m *toolNameMap) original(wire string) string {
	if m == nil {
		return wire
	}
	if orig, ok := m.rev[wire]; ok {
		return orig
	}
	return wire
}

func (m *toolNameMap) restore(calls []ToolCall) {
	for i := range calls {
		calls[i].Function.Name = m.original(calls[i].Function.Name)
	}
}

// buildPayload marshals the outbound request with wire-safe tool names and
// enforces that the model key never appears in the body.
func buildPayload(req ChatRequest, apiKey string) ([]byte, *toolNameMap, error) {
	names := newToolNameMap()
	msgs := make([]wireMessage, 0, len(req.Messages))
	for _, m := range req.Messages {
		content, cerr := wireContent(m)
		if cerr != nil {
			return nil, nil, cerr
		}
		wm := wireMessage{Role: m.Role, Content: content, ToolCallID: m.ToolCallID, Name: m.Name}
		if m.Name != "" {
			wm.Name = names.wire(m.Name)
		}
		if len(m.ToolCalls) > 0 {
			wm.ToolCalls = make([]ToolCall, len(m.ToolCalls))
			copy(wm.ToolCalls, m.ToolCalls)
			for i := range wm.ToolCalls {
				wm.ToolCalls[i].Function.Name = names.wire(wm.ToolCalls[i].Function.Name)
			}
		}
		if m.Role == "assistant" && m.Content == "" && len(m.ToolCalls) == 0 {
			continue
		}
		msgs = append(msgs, wm)
	}
	tools := make([]map[string]any, 0, len(req.Tools))
	for _, t := range req.Tools {
		copied := make(map[string]any, len(t))
		for k, v := range t {
			copied[k] = v
		}
		if fn, ok := t["function"].(map[string]any); ok {
			fnCopy := make(map[string]any, len(fn))
			for k, v := range fn {
				fnCopy[k] = v
			}
			if name, ok := fnCopy["name"].(string); ok {
				fnCopy["name"] = names.wire(name)
			}
			copied["function"] = fnCopy
		}
		tools = append(tools, copied)
	}
	effort := strings.ToLower(strings.TrimSpace(req.ReasoningEffort))
	if effort == "off" {
		effort = ""
	}
	body, err := json.Marshal(wireRequest{
		Model:           req.Model,
		Messages:        msgs,
		Tools:           tools,
		Temperature:     req.Temperature,
		MaxTokens:       req.MaxTokens,
		TopP:            req.TopP,
		ReasoningEffort: effort,
		Stream:          true,
		StreamOptions:   &wireStreamOptions{IncludeUsage: true},
	})
	if err != nil {
		return nil, nil, err
	}
	if apiKey != "" && bytes.Contains(body, []byte(apiKey)) {
		return nil, nil, errors.New("refusing to send model payload containing the API key")
	}
	return body, names, nil
}

// BuildPayload marshals the outbound request and enforces that the model key never appears in the body.
func BuildPayload(req ChatRequest, apiKey string) ([]byte, error) {
	body, _, err := buildPayload(req, apiKey)
	return body, err
}

type traceIDContextKey struct{}

// WithTraceID attaches a trace identifier to ctx so outgoing provider requests
// propagate X-LWT-Trace-Id to ai-gateway for end-to-end correlation.
func WithTraceID(ctx context.Context, traceID string) context.Context {
	if strings.TrimSpace(traceID) == "" {
		return ctx
	}
	return context.WithValue(ctx, traceIDContextKey{}, strings.TrimSpace(traceID))
}

// TraceIDFromContext returns the trace ID attached by WithTraceID, if any.
func TraceIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(traceIDContextKey{}).(string); ok {
		return v
	}
	return ""
}

// Stream performs the request and incrementally parses SSE content/tool_call deltas.
func (c *OpenAIClient) Stream(ctx context.Context, req ChatRequest, onDelta func(string)) (ChatResponse, error) {
	return c.StreamEvents(ctx, req, StreamCallbacks{OnDelta: onDelta})
}

// StreamEvents performs the request and reports content, reasoning and usage.
// Transient network errors and 429/5xx responses are retried with a small
// backoff only before any response body bytes are consumed.
func (c *OpenAIClient) StreamEvents(ctx context.Context, req ChatRequest, cb StreamCallbacks) (ChatResponse, error) {
	body, names, err := buildPayload(req, c.apiKey)
	if err != nil {
		return ChatResponse{}, err
	}
	var resp *http.Response
	for attempt := 0; ; attempt++ {
		httpReq, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/chat/completions", bytes.NewReader(body))
		if reqErr != nil {
			return ChatResponse{}, reqErr
		}
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Accept", "text/event-stream")
		if c.apiKey != "" {
			httpReq.Header.Set("Authorization", "Bearer "+c.apiKey)
		}
		if traceID := TraceIDFromContext(ctx); traceID != "" {
			httpReq.Header.Set("X-LWT-Trace-Id", traceID)
		}
		resp, err = c.client.Do(httpReq)
		retryable := false
		if err == nil {
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				break
			}
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			msg, _ := policy.RedactAndTruncate(strings.TrimSpace(string(raw)), 512)
			if msg == "" {
				msg = http.StatusText(resp.StatusCode)
			}
			apiErr := &APIError{StatusCode: resp.StatusCode, Message: msg}
			if (resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500) && attempt < c.maxRetries {
				retryable = true
			} else {
				return ChatResponse{}, apiErr
			}
			err = apiErr
		} else {
			err = fmt.Errorf("provider request failed: %w", sanitizeErr(err, c.apiKey))
			if attempt < c.maxRetries && ctx.Err() == nil {
				retryable = true
			}
		}
		if !retryable {
			return ChatResponse{}, err
		}
		backoff := time.Duration(120*(1<<attempt)) * time.Millisecond
		if backoff > 2*time.Second {
			backoff = 2 * time.Second
		}
		if resp != nil {
			if delay := retryAfter(resp.Header.Get("Retry-After"), time.Now()); delay > backoff {
				if delay > 30*time.Second {
					return ChatResponse{}, err
				}
				backoff = delay
			}
		}
		select {
		case <-ctx.Done():
			return ChatResponse{}, ctx.Err()
		case <-time.After(backoff):
		}
	}
	defer resp.Body.Close()
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	var out ChatResponse
	if !strings.Contains(ct, "text/event-stream") {
		out, err = parseJSONCompletion(resp.Body, cb)
	} else {
		out, err = parseSSE(resp.Body, cb)
	}
	if err != nil {
		return out, err
	}
	names.restore(out.ToolCalls)
	return out, nil
}

func sanitizeErr(err error, apiKey string) error {
	if err == nil {
		return nil
	}
	msg := policy.RedactString(err.Error())
	if apiKey != "" {
		msg = strings.ReplaceAll(msg, apiKey, "[REDACTED]")
	}
	return errors.New(msg)
}

type sseChunk struct {
	Choices []struct {
		Delta struct {
			Content          string `json:"content"`
			ReasoningContent string `json:"reasoning_content"`
			Reasoning        string `json:"reasoning"`
			ToolCalls        []struct {
				Index    int    `json:"index"`
				ID       string `json:"id"`
				Type     string `json:"type"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"delta"`
		FinishReason *string `json:"finish_reason"`
	} `json:"choices"`
	Usage *wireUsage `json:"usage"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

type wireUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

func (u *wireUsage) toUsage() (Usage, bool) {
	if u == nil {
		return Usage{}, false
	}
	total := u.TotalTokens
	if total == 0 {
		total = u.PromptTokens + u.CompletionTokens
	}
	if total == 0 && u.PromptTokens == 0 && u.CompletionTokens == 0 {
		return Usage{}, false
	}
	return Usage{PromptTokens: u.PromptTokens, CompletionTokens: u.CompletionTokens, TotalTokens: total}, true
}

// thinkSplitter separates inline <think>...</think> blocks from content deltas
// across chunk boundaries and forwards them to the matching callback.
type thinkSplitter struct {
	inThink     bool
	buf         string
	content     *string
	reasoning   *string
	onContent   func(string)
	onReasoning func(string)
}

func newThinkSplitter(out *ChatResponse, cb StreamCallbacks) *thinkSplitter {
	return &thinkSplitter{
		content:     &out.Content,
		reasoning:   &out.Reasoning,
		onContent:   cb.OnDelta,
		onReasoning: cb.OnReasoning,
	}
}

const (
	openThinkTag  = "<think>"
	closeThinkTag = "</think>"
)

func (t *thinkSplitter) emitContent(s string) {
	if s == "" {
		return
	}
	*t.content += s
	if t.onContent != nil {
		t.onContent(s)
	}
}

func (t *thinkSplitter) emitReasoning(s string) {
	if s == "" {
		return
	}
	*t.reasoning += s
	if t.onReasoning != nil {
		t.onReasoning(s)
	}
}

// splitTagHold returns the longest suffix of s that could be a prefix of tag.
func splitTagHold(s, tag string) int {
	max := len(tag) - 1
	if len(s) < max {
		max = len(s)
	}
	for k := max; k > 0; k-- {
		if strings.HasPrefix(tag, s[len(s)-k:]) {
			return k
		}
	}
	return 0
}

func (t *thinkSplitter) feed(content string) {
	t.buf += content
	for {
		if !t.inThink {
			if idx := strings.Index(t.buf, openThinkTag); idx >= 0 {
				t.emitContent(t.buf[:idx])
				t.buf = t.buf[idx+len(openThinkTag):]
				t.inThink = true
				continue
			}
			hold := splitTagHold(t.buf, openThinkTag)
			if hold > 0 {
				t.emitContent(t.buf[:len(t.buf)-hold])
				t.buf = t.buf[len(t.buf)-hold:]
			} else {
				t.emitContent(t.buf)
				t.buf = ""
			}
			return
		}
		if idx := strings.Index(t.buf, closeThinkTag); idx >= 0 {
			t.emitReasoning(t.buf[:idx])
			t.buf = t.buf[idx+len(closeThinkTag):]
			t.inThink = false
			continue
		}
		hold := splitTagHold(t.buf, closeThinkTag)
		if hold > 0 {
			t.emitReasoning(t.buf[:len(t.buf)-hold])
			t.buf = t.buf[len(t.buf)-hold:]
		} else {
			t.emitReasoning(t.buf)
			t.buf = ""
		}
		return
	}
}

func (t *thinkSplitter) flush() {
	if t.buf == "" {
		return
	}
	if t.inThink {
		t.emitReasoning(t.buf)
	} else {
		t.emitContent(t.buf)
	}
	t.buf = ""
}

func parseSSE(r io.Reader, cb StreamCallbacks) (ChatResponse, error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	var out ChatResponse
	splitter := newThinkSplitter(&out, cb)
	defer splitter.flush()
	var dataLines []string
	// keep insertion order for tool call indexes
	indexOrder := make([]int, 0, 4)
	calls := make(map[int]*ToolCall)
	done := false

	process := func() error {
		if len(dataLines) == 0 {
			return nil
		}
		payload := strings.TrimSpace(strings.Join(dataLines, "\n"))
		dataLines = dataLines[:0]
		if payload == "" {
			return nil
		}
		if payload == "[DONE]" {
			done = true
			return nil
		}
		var chunk sseChunk
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			return fmt.Errorf("invalid provider SSE chunk: %w", err)
		}
		if chunk.Error != nil && chunk.Error.Message != "" {
			return fmt.Errorf("provider stream error: %s", policy.RedactString(chunk.Error.Message))
		}
		if u, ok := chunk.Usage.toUsage(); ok {
			out.Usage = u
		}
		for _, ch := range chunk.Choices {
			if ch.Delta.ReasoningContent != "" {
				splitter.emitReasoning(ch.Delta.ReasoningContent)
			} else if ch.Delta.Reasoning != "" {
				splitter.emitReasoning(ch.Delta.Reasoning)
			}
			if ch.Delta.Content != "" {
				splitter.feed(ch.Delta.Content)
			}
			for _, tc := range ch.Delta.ToolCalls {
				cur, ok := calls[tc.Index]
				if !ok {
					cur = &ToolCall{Type: "function"}
					calls[tc.Index] = cur
					indexOrder = append(indexOrder, tc.Index)
				}
				if tc.ID != "" {
					cur.ID = tc.ID
				}
				if tc.Type != "" {
					cur.Type = tc.Type
				}
				if tc.Function.Name != "" {
					cur.Function.Name += tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					cur.Function.Arguments += tc.Function.Arguments
				}
			}
			if ch.FinishReason != nil && *ch.FinishReason != "" {
				out.FinishReason = *ch.FinishReason
			}
		}
		return nil
	}

	for sc.Scan() {
		line := strings.TrimSuffix(sc.Text(), "\r")
		if line == "" {
			if err := process(); err != nil {
				return out, err
			}
			if done {
				break
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue // SSE comment (heartbeat)
		}
		if strings.HasPrefix(line, "data:") {
			v := strings.TrimPrefix(line, "data:")
			v = strings.TrimPrefix(v, " ")
			dataLines = append(dataLines, v)
		}
		// event:/id:/retry: lines are ignored; blank line dispatches.
	}
	if err := sc.Err(); err != nil {
		return out, err
	}
	if !done {
		if err := process(); err != nil {
			return out, err
		}
	}
	splitter.flush()
	sort.Ints(indexOrder)
	for _, idx := range indexOrder {
		tc := calls[idx]
		if tc.Type == "" {
			tc.Type = "function"
		}
		out.ToolCalls = append(out.ToolCalls, *tc)
	}
	return out, nil
}

type jsonCompletion struct {
	Choices []struct {
		Message struct {
			Content          string     `json:"content"`
			ReasoningContent string     `json:"reasoning_content"`
			Reasoning        string     `json:"reasoning"`
			ToolCalls        []ToolCall `json:"tool_calls"`
		} `json:"message"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *wireUsage `json:"usage"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func parseJSONCompletion(r io.Reader, cb StreamCallbacks) (ChatResponse, error) {
	data, err := io.ReadAll(io.LimitReader(r, 4*1024*1024))
	if err != nil {
		return ChatResponse{}, err
	}
	var comp jsonCompletion
	if err := json.Unmarshal(data, &comp); err != nil {
		return ChatResponse{}, fmt.Errorf("invalid provider response: %w", err)
	}
	if comp.Error != nil && comp.Error.Message != "" {
		return ChatResponse{}, fmt.Errorf("provider error: %s", policy.RedactString(comp.Error.Message))
	}
	if len(comp.Choices) == 0 {
		return ChatResponse{}, errors.New("provider returned no choices")
	}
	ch := comp.Choices[0]
	var out ChatResponse
	out.ToolCalls = ch.Message.ToolCalls
	out.FinishReason = ch.FinishReason
	if u, ok := comp.Usage.toUsage(); ok {
		out.Usage = u
	}
	splitter := newThinkSplitter(&out, cb)
	if ch.Message.ReasoningContent != "" {
		splitter.emitReasoning(ch.Message.ReasoningContent)
	} else if ch.Message.Reasoning != "" {
		splitter.emitReasoning(ch.Message.Reasoning)
	}
	if ch.Message.Content != "" {
		splitter.feed(ch.Message.Content)
	}
	splitter.flush()
	return out, nil
}

func retryAfter(value string, now time.Time) time.Duration {
	if sec, err := strconv.ParseUint(strings.TrimSpace(value), 10, 32); err == nil {
		return time.Duration(sec) * time.Second
	}
	if date, err := http.ParseTime(value); err == nil && date.After(now) {
		return date.Sub(now)
	}
	return 0
}
