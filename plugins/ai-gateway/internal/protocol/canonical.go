package protocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

const (
	ProtoOpenAIChat      = "openai_chat"
	ProtoOpenAIResponses = "openai_responses"
	ProtoAnthropic       = "anthropic_messages"
	ProtoGemini          = "gemini_native"
)

func ValidProtocol(p string) bool {
	switch p {
	case ProtoOpenAIChat, ProtoOpenAIResponses, ProtoAnthropic, ProtoGemini:
		return true
	}
	return false
}

// GatewayError is a protocol-neutral error encoded per ingress protocol.
type GatewayError struct {
	Status  int
	Code    string
	Message string
}

func (e *GatewayError) Error() string { return e.Code + ": " + e.Message }

func NewError(status int, code, message string) *GatewayError {
	return &GatewayError{Status: status, Code: code, Message: message}
}

func AsGatewayError(err error) *GatewayError {
	if err == nil {
		return nil
	}
	if ge, ok := err.(*GatewayError); ok {
		return ge
	}
	return NewError(http.StatusInternalServerError, "internal_error", "internal gateway error")
}

type Image struct {
	MediaType    string
	Data         string
	CacheControl map[string]any
}

type ToolCall struct {
	ID           string
	Name         string
	Arguments    string
	CacheControl map[string]any
}

type ToolResult struct {
	CallID       string
	Name         string
	Content      string
	IsError      bool
	CacheControl map[string]any
}

// ContentPart preserves an ordered message content block and its prompt
// caching marker for lossless Anthropic round-trips.
type ContentPart struct {
	Type         string
	Text         string
	Image        *Image
	ToolCall     *ToolCall
	ToolResult   *ToolResult
	CacheControl map[string]any
}

// SystemBlock is a prompt block in the request system prompt.
type SystemBlock struct {
	Text         string
	CacheControl map[string]any
}

type Message struct {
	Role        string // "user" or "assistant"
	Text        string
	Images      []Image
	ToolCalls   []ToolCall
	ToolResults []ToolResult
	Parts       []ContentPart
}

type Tool struct {
	Name         string
	Description  string
	Parameters   json.RawMessage
	CacheControl map[string]any
}

type ToolChoice struct {
	Mode string // auto | none | required | tool
	Name string
}

// Request is the canonical ingress request.
type Request struct {
	Model        string
	System       string
	SystemBlocks []SystemBlock
	Messages     []Message
	Tools        []Tool
	ToolChoice   *ToolChoice
	MaxTokens    int
	Temperature  *float64
	TopP         *float64
	Stop         []string
	Stream       bool
	IncludeUsage bool
}

// Usage uses OpenAI-style prompt-token semantics: PromptTokens is the total
// prompt token count, including CachedTokens (prompt cache reads) and
// CacheCreationTokens (prompt cache writes). Protocols that report uncached
// input separately (Anthropic) must normalize on decode and subtract on encode.
type Usage struct {
	PromptTokens        int `json:"promptTokens"`
	CompletionTokens    int `json:"completionTokens"`
	TotalTokens         int `json:"totalTokens"`
	CachedTokens        int `json:"cachedTokens,omitempty"`
	CacheCreationTokens int `json:"cacheCreationTokens,omitempty"`
	ReasoningTokens     int `json:"reasoningTokens,omitempty"`
}

type Response struct {
	ID         string
	Model      string
	Text       string
	ToolCalls  []ToolCall
	StopReason string
	Usage      Usage
}

const (
	EventStart     = "start"
	EventText      = "text_delta"
	EventToolStart = "tool_start"
	EventToolArgs  = "tool_args_delta"
	EventToolStop  = "tool_stop"
	EventUsage     = "usage"
	EventDone      = "done"
	EventError     = "error"
)

type StreamEvent struct {
	Type       string
	ID         string
	Name       string
	Text       string
	Arguments  string
	Model      string
	StopReason string
	Usage      *Usage
	Err        *GatewayError
}

type StreamDecoder interface {
	DecodeEvent(ev SSEEvent) ([]StreamEvent, error)
	Finish() []StreamEvent
}

type StreamEncoder interface {
	WriteEvent(ev StreamEvent) error
	Close() error
}

type StreamOptions struct {
	IncludeUsage bool
}

type Codec interface {
	DecodeRequest(body []byte, pathModel string) (*Request, error)
	EncodeRequest(req *Request, upstreamModel string, stream bool) ([]byte, error)
	DecodeResponse(body []byte) (*Response, error)
	EncodeResponse(resp *Response, model string) ([]byte, error)
	NewStreamDecoder() StreamDecoder
	NewStreamEncoder(w Writer, model string, opts StreamOptions) StreamEncoder
}

// Writer is the minimal output contract encoders need; http.ResponseWriter satisfies it.
type Writer interface {
	Write(p []byte) (int, error)
}

func CodecFor(proto string) (Codec, bool) {
	switch proto {
	case ProtoOpenAIChat:
		return openaiChatCodec{}, true
	case ProtoOpenAIResponses:
		return openaiResponsesCodec{}, true
	case ProtoAnthropic:
		return anthropicCodec{}, true
	case ProtoGemini:
		return geminiCodec{}, true
	}
	return nil, false
}

// RewriteModel replaces only the JSON "model" field, preserving unknown fields
// and numeric literals via json.Number.
func RewriteModel(body []byte, model string) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		return nil, NewError(http.StatusBadRequest, "invalid_request", "request body must be a JSON object")
	}
	if obj == nil {
		return nil, NewError(http.StatusBadRequest, "invalid_request", "request body must be a JSON object")
	}
	obj["model"] = model
	return json.Marshal(obj)
}

// JSONObject decodes a single JSON object with UseNumber.
func JSONObject(body []byte) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		return nil, NewError(http.StatusBadRequest, "invalid_request", "request body must be a JSON object")
	}
	if obj == nil {
		return nil, NewError(http.StatusBadRequest, "invalid_request", "request body must be a JSON object")
	}
	return obj, nil
}

func MarshalNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

var allowedImageMediaTypes = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/jpg":  true,
	"image/webp": true,
	"image/gif":  true,
}

// ValidateImageMediaType enforces the bitmap-only image MIME whitelist and
// rejects SVG/HTML/XML payloads.
func ValidateImageMediaType(media string) error {
	m := strings.ToLower(strings.TrimSpace(media))
	if m == "image/svg+xml" || strings.HasPrefix(m, "image/svg") {
		return NewError(http.StatusBadRequest, "unsupported_content", "SVG images are not supported")
	}
	if !allowedImageMediaTypes[m] {
		return NewError(http.StatusBadRequest, "unsupported_content", "unsupported image media type; use image/png, image/jpeg, image/webp or image/gif")
	}
	return nil
}

// ParseDataURL accepts only base64 bitmap data URLs. Remote URLs and non-image
// or SVG data URLs are rejected.
func ParseDataURL(raw string) (Image, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) < 5 || !strings.EqualFold(raw[:5], "data:") {
		return Image{}, NewError(http.StatusBadRequest, "unsupported_content", "remote image URLs are not supported; use a base64 data URL")
	}
	rest := raw[5:]
	comma := strings.IndexByte(rest, ',')
	if comma <= 0 {
		return Image{}, NewError(http.StatusBadRequest, "invalid_request", "malformed data URL")
	}
	meta, data := rest[:comma], rest[comma+1:]
	parts := strings.Split(meta, ";")
	media := strings.ToLower(strings.TrimSpace(parts[0]))
	isBase64 := false
	for _, p := range parts[1:] {
		if strings.EqualFold(strings.TrimSpace(p), "base64") {
			isBase64 = true
		}
	}
	if !isBase64 {
		return Image{}, NewError(http.StatusBadRequest, "unsupported_content", "only base64 data URLs are supported")
	}
	if err := ValidateImageMediaType(media); err != nil {
		return Image{}, err
	}
	if strings.TrimSpace(data) == "" {
		return Image{}, NewError(http.StatusBadRequest, "invalid_request", "empty image data")
	}
	return Image{MediaType: media, Data: data}, nil
}

// ValidateSameProtocolImages inspects same-protocol passthrough request bodies
// and rejects remote image URLs and SVG/unsupported image media types.
func ValidateSameProtocolImages(proto string, body []byte) error {
	obj, err := JSONObject(body)
	if err != nil {
		return err
	}
	switch proto {
	case ProtoOpenAIChat, ProtoOpenAIResponses:
		if err := validateOpenAIImageFields(obj["messages"]); err != nil {
			return err
		}
		return validateOpenAIImageFields(obj["input"])
	case ProtoAnthropic:
		return validateAnthropicImageFields(obj)
	case ProtoGemini:
		return validateGeminiImageFields(obj)
	}
	return nil
}

func validateOpenAIImageFields(v any) error {
	switch x := v.(type) {
	case []any:
		for _, item := range x {
			if err := validateOpenAIImageFields(item); err != nil {
				return err
			}
		}
	case map[string]any:
		switch strings.ToLower(stringAt(x, "type")) {
		case "image_url":
			var raw string
			if iu := mapAt(x, "image_url"); iu != nil {
				raw = stringAt(iu, "url")
			} else {
				raw = stringAt(x, "image_url")
			}
			if strings.TrimSpace(raw) == "" {
				return NewError(http.StatusBadRequest, "invalid_request", "image_url.url is required")
			}
			if _, err := ParseDataURL(raw); err != nil {
				return err
			}
		case "input_image":
			raw := stringAt(x, "image_url")
			if raw == "" {
				if iu := mapAt(x, "image_url"); iu != nil {
					raw = stringAt(iu, "url")
				}
			}
			if strings.TrimSpace(raw) != "" {
				if _, err := ParseDataURL(raw); err != nil {
					return err
				}
			}
		}
		if err := validateOpenAIImageFields(x["content"]); err != nil {
			return err
		}
		for _, val := range x {
			if _, isMap := val.(map[string]any); isMap {
				if err := validateOpenAIImageFields(val); err != nil {
					return err
				}
			} else if _, isSlice := val.([]any); isSlice {
				if err := validateOpenAIImageFields(val); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func validateAnthropicImageFields(v any) error {
	switch x := v.(type) {
	case []any:
		for _, item := range x {
			if err := validateAnthropicImageFields(item); err != nil {
				return err
			}
		}
	case map[string]any:
		if strings.EqualFold(stringAt(x, "type"), "image") {
			src := mapAt(x, "source")
			if src == nil {
				return NewError(http.StatusBadRequest, "invalid_request", "image block missing source")
			}
			switch strings.ToLower(stringAt(src, "type")) {
			case "base64":
				if err := ValidateImageMediaType(stringAt(src, "media_type")); err != nil {
					return err
				}
				if strings.TrimSpace(stringAt(src, "data")) == "" {
					return NewError(http.StatusBadRequest, "invalid_request", "image source missing data")
				}
			case "url":
				return NewError(http.StatusBadRequest, "unsupported_content", "remote image URLs are not supported; use base64 source")
			default:
				return NewError(http.StatusBadRequest, "unsupported_content", "unsupported image source type")
			}
		}
		for _, val := range x {
			if err := validateAnthropicImageFields(val); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateGeminiInlineData(m map[string]any) error {
	mime := stringAt(m, "mimeType")
	if mime == "" {
		mime = stringAt(m, "mime_type")
	}
	lower := strings.ToLower(strings.TrimSpace(mime))
	if lower == "image/svg+xml" || strings.HasPrefix(lower, "image/svg") {
		return NewError(http.StatusBadRequest, "unsupported_content", "SVG images are not supported")
	}
	if strings.HasPrefix(lower, "image/") {
		return ValidateImageMediaType(lower)
	}
	return nil
}

func validateGeminiImageFields(v any) error {
	switch x := v.(type) {
	case []any:
		for _, item := range x {
			if err := validateGeminiImageFields(item); err != nil {
				return err
			}
		}
	case map[string]any:
		for key, val := range x {
			switch key {
			case "inlineData", "inline_data":
				if m, ok := val.(map[string]any); ok {
					if err := validateGeminiInlineData(m); err != nil {
						return err
					}
				}
			case "fileData", "file_data":
				return NewError(http.StatusBadRequest, "unsupported_content", "remote fileData is not supported; use inlineData base64")
			}
			if err := validateGeminiImageFields(val); err != nil {
				return err
			}
		}
	}
	return nil
}

func imageDataURL(img Image) string {
	return "data:" + img.MediaType + ";base64," + img.Data
}

func ParseArgumentsObject(args string) map[string]any {
	dec := json.NewDecoder(strings.NewReader(args))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil || m == nil {
		return map[string]any{}
	}
	return m
}

func ArgumentsFromAny(v any) string {
	if v == nil {
		return "{}"
	}
	if s, ok := v.(string); ok {
		return s
	}
	b, err := MarshalNoEscape(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}

// NormalizeBaseURL joins an API base with a suffix. Suffixes include leading
// version segments, while base URLs may already contain /v1 or /v1beta.
func NormalizeBaseURL(base string, versionPrefixes []string, suffix string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(base))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid base url")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("base url must not contain userinfo, query or fragment")
	}
	path := strings.TrimRight(u.Path, "/")
	for {
		trimmed := false
		for _, vp := range versionPrefixes {
			if strings.HasSuffix(path, vp) {
				path = strings.TrimRight(strings.TrimSuffix(path, vp), "/")
				trimmed = true
			}
		}
		if !trimmed {
			break
		}
	}
	u.Path = path + suffix
	u.RawPath = ""
	return u.String(), nil
}

func OpenAIChatURL(base string) (string, error) {
	return NormalizeBaseURL(base, []string{"/v1"}, "/v1/chat/completions")
}

func OpenAIResponsesURL(base string) (string, error) {
	return NormalizeBaseURL(base, []string{"/v1"}, "/v1/responses")
}

func AnthropicMessagesURL(base string) (string, error) {
	return NormalizeBaseURL(base, []string{"/v1"}, "/v1/messages")
}

func AnthropicModelsURL(base string) (string, error) {
	return NormalizeBaseURL(base, []string{"/v1"}, "/v1/models")
}

func OpenAIModelsURL(base string) (string, error) {
	return NormalizeBaseURL(base, []string{"/v1"}, "/v1/models")
}

func GeminiURL(base, model, action string, sse bool) (string, error) {
	u, err := NormalizeBaseURL(base, []string{"/v1beta", "/v1"}, "/v1beta/models/"+url.PathEscape(model)+":"+action)
	if err != nil {
		return "", err
	}
	if sse {
		u += "?alt=sse"
	}
	return u, nil
}

func GeminiModelsURL(base string) (string, error) {
	return NormalizeBaseURL(base, []string{"/v1beta", "/v1"}, "/v1beta/models")
}

func MapCanonicalToOpenAIStop(reason string) string {
	switch reason {
	case "length":
		return "length"
	case "tool_calls":
		return "tool_calls"
	case "content_filter":
		return "content_filter"
	case "stop_sequence", "stop":
		return "stop"
	default:
		return "stop"
	}
}

func MapOpenAIToCanonicalStop(reason string) string {
	switch reason {
	case "length":
		return "length"
	case "tool_calls", "function_call":
		return "tool_calls"
	case "content_filter":
		return "content_filter"
	case "stop_sequence":
		return "stop_sequence"
	case "stop":
		return "stop"
	default:
		return "stop"
	}
}

func MapCanonicalToAnthropicStop(reason string) string {
	switch reason {
	case "length":
		return "max_tokens"
	case "tool_calls":
		return "tool_use"
	case "content_filter":
		return "refusal"
	case "stop_sequence":
		return "stop_sequence"
	default:
		return "end_turn"
	}
}

func MapAnthropicToCanonicalStop(reason string) string {
	switch reason {
	case "max_tokens":
		return "length"
	case "tool_use":
		return "tool_calls"
	case "stop_sequence":
		return "stop_sequence"
	case "refusal":
		return "content_filter"
	case "model_context_window_exceeded":
		return "length"
	case "end_turn", "pause_turn":
		return "stop"
	default:
		return "stop"
	}
}

func MapCanonicalToGeminiFinish(reason string) string {
	switch reason {
	case "length":
		return "MAX_TOKENS"
	case "content_filter":
		return "SAFETY"
	default:
		return "STOP"
	}
}

func MapGeminiToCanonicalFinish(reason string, hasToolCalls bool) string {
	switch strings.ToUpper(reason) {
	case "MAX_TOKENS":
		return "length"
	case "SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "RECITATION":
		return "content_filter"
	case "MALFORMED_FUNCTION_CALL", "OTHER", "LANGUAGE", "STOP", "":
		if hasToolCalls {
			return "tool_calls"
		}
		return "stop"
	default:
		if hasToolCalls {
			return "tool_calls"
		}
		return "stop"
	}
}

func openAITypeForStatus(status int) string {
	switch status {
	case http.StatusBadRequest:
		return "invalid_request_error"
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusForbidden:
		return "permission_error"
	case http.StatusNotFound:
		return "not_found_error"
	case http.StatusRequestEntityTooLarge:
		return "invalid_request_error"
	case http.StatusTooManyRequests:
		return "rate_limit_error"
	default:
		if status >= 500 {
			return "api_error"
		}
		return "invalid_request_error"
	}
}

func anthropicTypeForStatus(status int, code string) string {
	switch status {
	case http.StatusBadRequest:
		return "invalid_request_error"
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusForbidden:
		return "permission_error"
	case http.StatusNotFound:
		return "not_found_error"
	case http.StatusRequestEntityTooLarge:
		return "request_too_large"
	case http.StatusTooManyRequests:
		return "rate_limit_error"
	default:
		if code == "upstream_unavailable" || status == 529 {
			return "overloaded_error"
		}
		if status >= 500 {
			return "api_error"
		}
		return "invalid_request_error"
	}
}

func geminiStatusForHTTP(status int) string {
	switch status {
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		return "INVALID_ARGUMENT"
	case http.StatusUnauthorized:
		return "UNAUTHENTICATED"
	case http.StatusForbidden:
		return "PERMISSION_DENIED"
	case http.StatusNotFound:
		return "NOT_FOUND"
	case http.StatusRequestEntityTooLarge:
		return "FAILED_PRECONDITION"
	case http.StatusTooManyRequests:
		return "RESOURCE_EXHAUSTED"
	case http.StatusGatewayTimeout:
		return "DEADLINE_EXCEEDED"
	case http.StatusServiceUnavailable, 529:
		return "UNAVAILABLE"
	default:
		if status >= 500 {
			return "INTERNAL"
		}
		return "INVALID_ARGUMENT"
	}
}

// ErrorBody encodes a GatewayError in the given ingress protocol's JSON shape.
func ErrorBody(proto string, ge *GatewayError) []byte {
	if ge == nil {
		ge = NewError(http.StatusInternalServerError, "internal_error", "internal gateway error")
	}
	switch proto {
	case ProtoAnthropic:
		b, _ := MarshalNoEscape(map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    anthropicTypeForStatus(ge.Status, ge.Code),
				"message": ge.Message,
			},
		})
		return b
	case ProtoGemini:
		b, _ := MarshalNoEscape(map[string]any{
			"error": map[string]any{
				"code":    ge.Status,
				"message": ge.Message,
				"status":  geminiStatusForHTTP(ge.Status),
			},
		})
		return b
	default:
		b, _ := MarshalNoEscape(map[string]any{
			"error": map[string]any{
				"message": ge.Message,
				"type":    openAITypeForStatus(ge.Status),
				"param":   nil,
				"code":    ge.Code,
			},
		})
		return b
	}
}

// StreamErrorEvent builds the protocol-native in-stream error payload.
func StreamErrorEvent(proto string, ge *GatewayError) (eventName string, data []byte) {
	if ge == nil {
		ge = NewError(http.StatusBadGateway, "stream_error", "upstream stream error")
	}
	switch proto {
	case ProtoAnthropic:
		b, _ := MarshalNoEscape(map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    anthropicTypeForStatus(ge.Status, ge.Code),
				"message": ge.Message,
			},
		})
		return "error", b
	case ProtoGemini:
		b, _ := MarshalNoEscape(map[string]any{
			"error": map[string]any{
				"code":    ge.Status,
				"message": ge.Message,
				"status":  geminiStatusForHTTP(ge.Status),
			},
		})
		return "", b
	default:
		b, _ := MarshalNoEscape(map[string]any{
			"error": map[string]any{
				"message": ge.Message,
				"type":    openAITypeForStatus(ge.Status),
				"param":   nil,
				"code":    ge.Code,
			},
		})
		return "", b
	}
}

// Model list payloads. format is "openai", "anthropic" or "gemini".
func ModelsBody(format string, aliases []string) []byte {
	switch format {
	case "anthropic":
		data := make([]any, 0, len(aliases))
		for _, a := range aliases {
			data = append(data, map[string]any{
				"type":         "model",
				"id":           a,
				"display_name": a,
				"created_at":   "1970-01-01T00:00:00Z",
			})
		}
		first, last := "", ""
		if len(aliases) > 0 {
			first, last = aliases[0], aliases[len(aliases)-1]
		}
		b, _ := MarshalNoEscape(map[string]any{
			"data": data, "has_more": false, "first_id": first, "last_id": last,
		})
		return b
	case "gemini":
		models := make([]any, 0, len(aliases))
		for _, a := range aliases {
			models = append(models, map[string]any{
				"name":                       "models/" + a,
				"displayName":                a,
				"description":                "LWT AI Gateway alias",
				"version":                    "1",
				"supportedGenerationMethods": []string{"generateContent", "streamGenerateContent"},
			})
		}
		b, _ := MarshalNoEscape(map[string]any{"models": models})
		return b
	default:
		data := make([]any, 0, len(aliases))
		for _, a := range aliases {
			data = append(data, map[string]any{
				"id": a, "object": "model", "created": 0, "owned_by": "lwt-ai-gateway",
			})
		}
		b, _ := MarshalNoEscape(map[string]any{"object": "list", "data": data})
		return b
	}
}

// Helpers for extracting loosely typed JSON.

func mapAt(m map[string]any, key string) map[string]any {
	if v, ok := m[key].(map[string]any); ok {
		return v
	}
	return nil
}

func sliceAt(m map[string]any, key string) []any {
	if v, ok := m[key].([]any); ok {
		return v
	}
	return nil
}

func stringAt(m map[string]any, key string) string {
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

func boolAt(m map[string]any, key string) bool {
	if v, ok := m[key].(bool); ok {
		return v
	}
	return false
}

func intAt(m map[string]any, key string) int {
	switch v := m[key].(type) {
	case json.Number:
		if i, err := v.Int64(); err == nil {
			return int(i)
		}
		if f, err := v.Float64(); err == nil {
			return int(f)
		}
	case float64:
		return int(v)
	case int:
		return v
	}
	return 0
}

func floatPtrAt(m map[string]any, key string) *float64 {
	switch v := m[key].(type) {
	case json.Number:
		if f, err := v.Float64(); err == nil {
			return &f
		}
	case float64:
		return &v
	}
	return nil
}

func rawJSON(v any) json.RawMessage {
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return b
}

func toFloat(v any) float64 {
	switch n := v.(type) {
	case json.Number:
		f, _ := n.Float64()
		return f
	case float64:
		return n
	case int:
		return float64(n)
	}
	return 0
}
