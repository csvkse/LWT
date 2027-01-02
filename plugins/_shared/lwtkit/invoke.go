package lwtkit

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
)

const (
	// HeaderInternalSecret is the LWT host-to-plugin / inter-plugin secret header.
	HeaderInternalSecret = "X-LWT-Internal-Secret"
	// HeaderCallerPlugin identifies the calling plugin ID.
	HeaderCallerPlugin = "X-LWT-Caller-Plugin"
	// HeaderIdempotencyKey carries the request idempotency key.
	HeaderIdempotencyKey = "Idempotency-Key"

	defaultInvokePath       = "/api/Plugins/Invoke"
	defaultInvokeTimeout    = 30 * time.Second
	maxInvokeResponseBytes  = 8 * 1024 * 1024 // 8 MiB
	maxErrorSnippetBytes    = 2048
)

// PluginInvokeRequest mirrors LWT host's PluginInvokeRequest DTO
// (POST /api/Plugins/Invoke). Note that Payload is a JSON string, not a nested object.
type PluginInvokeRequest struct {
	PluginID     string            `json:"pluginId"`
	ActionOrPath string            `json:"actionOrPath"`
	Method       string            `json:"method,omitempty"`
	Payload      string            `json:"payload,omitempty"`
	ContentType  string            `json:"contentType,omitempty"`
	Headers      map[string]string `json:"headers,omitempty"`
	CallerAuth   string            `json:"callerAuth,omitempty"`
	MaxRetries   int               `json:"maxRetries,omitempty"`
}

// PluginInvokeResponse mirrors LWT host's PluginInvokeResponse DTO.
type PluginInvokeResponse struct {
	Success     bool     `json:"success"`
	StatusCode  int      `json:"statusCode"`
	Output      string   `json:"output,omitempty"`
	Payload     string   `json:"payload,omitempty"`
	Error       string   `json:"error,omitempty"`
	ContentType string   `json:"contentType,omitempty"`
	DurationMs  float64  `json:"durationMs,omitempty"`
	LatencyMs   float64  `json:"latencyMs,omitempty"`
	Logs        []string `json:"logs,omitempty"`
}

// Body returns Output if non-empty, otherwise Payload.
func (r *PluginInvokeResponse) Body() string {
	if r == nil {
		return ""
	}
	if r.Output != "" {
		return r.Output
	}
	return r.Payload
}

// InvokeOptions customizes a single PluginInvokeClient call.
type InvokeOptions struct {
	Method         string
	ContentType    string
	Headers        map[string]string
	BearerToken    string
	InternalSecret string
	CallerPlugin   string
	CallerAuth     string
	IdempotencyKey string
	Timeout        time.Duration
	MaxRetries     int
	// DirectBaseURL, when set, bypasses the host /api/Plugins/Invoke proxy and
	// sends the HTTP request directly to DirectBaseURL + ActionOrPath.
	DirectBaseURL string
}

// PluginInvokeError represents a non-2xx or unsuccessful plugin invocation.
type PluginInvokeError struct {
	PluginID     string
	ActionOrPath string
	StatusCode   int
	Message      string
	Body         string
}

func (e *PluginInvokeError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("plugin invoke %s %s failed (%d): %s", e.PluginID, e.ActionOrPath, e.StatusCode, e.Message)
	}
	return fmt.Sprintf("plugin invoke %s %s failed (%d)", e.PluginID, e.ActionOrPath, e.StatusCode)
}

// PluginInvokeClient is a unified HTTP client for invoking LWT plugins either
// through the host proxy (POST /api/Plugins/Invoke) or via a direct internal URL.
type PluginInvokeClient struct {
	HostURL        string
	DirectBaseURL  string
	InternalSecret string
	BearerToken    string
	CallerPlugin   string
	HTTPClient     *http.Client
}

// NewPluginInvokeClientFromEnv builds a PluginInvokeClient from standard LWT env vars:
// LWT_HOST_INTERNAL_URL (fallback LWT_API_BASE, default http://127.0.0.1:5270),
// LWT_INTERNAL_SECRET (fallback LWT_PLUGIN_SECRET), and LWT_PLUGIN_ID.
func NewPluginInvokeClientFromEnv(callerPlugin string) *PluginInvokeClient {
	hostURL := strings.TrimRight(strings.TrimSpace(os.Getenv("LWT_HOST_INTERNAL_URL")), "/")
	if hostURL == "" {
		hostURL = strings.TrimRight(strings.TrimSpace(os.Getenv("LWT_API_BASE")), "/")
	}
	if hostURL == "" {
		hostURL = "http://127.0.0.1:5270"
	}
	secret := strings.TrimSpace(os.Getenv("LWT_INTERNAL_SECRET"))
	if secret == "" {
		secret = strings.TrimSpace(os.Getenv("LWT_PLUGIN_SECRET"))
	}
	if callerPlugin == "" {
		callerPlugin = strings.TrimSpace(os.Getenv("LWT_PLUGIN_ID"))
	}
	return NewPluginInvokeClient(hostURL, secret, callerPlugin, defaultInvokeTimeout)
}

// NewPluginInvokeClient creates a PluginInvokeClient with explicit settings.
func NewPluginInvokeClient(hostURL, internalSecret, callerPlugin string, timeout time.Duration) *PluginInvokeClient {
	if timeout <= 0 {
		timeout = defaultInvokeTimeout
	}
	return &PluginInvokeClient{
		HostURL:        strings.TrimRight(strings.TrimSpace(hostURL), "/"),
		InternalSecret: strings.TrimSpace(internalSecret),
		CallerPlugin:   strings.TrimSpace(callerPlugin),
		HTTPClient:     &http.Client{Timeout: timeout},
	}
}

// Enabled reports whether the client has enough configuration to make a request.
func (c *PluginInvokeClient) Enabled() bool {
	if c == nil {
		return false
	}
	if c.DirectBaseURL != "" {
		return true
	}
	return c.HostURL != "" && (c.InternalSecret != "" || c.BearerToken != "")
}

func (c *PluginInvokeClient) httpClient() *http.Client {
	if c != nil && c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: defaultInvokeTimeout}
}

// Invoke calls a target plugin. If opts.DirectBaseURL (or c.DirectBaseURL when HostURL is empty)
// is set, it invokes the direct HTTP endpoint; otherwise it invokes via POST {HostURL}/api/Plugins/Invoke.
func (c *PluginInvokeClient) Invoke(
	ctx context.Context,
	pluginID, actionOrPath string,
	payload any,
	opts *InvokeOptions,
) (*PluginInvokeResponse, error) {
	if c == nil {
		return nil, fmt.Errorf("PluginInvokeClient is nil")
	}
	o := InvokeOptions{}
	if opts != nil {
		o = *opts
	}
	if o.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, o.Timeout)
		defer cancel()
	}

	directURL := strings.TrimRight(strings.TrimSpace(o.DirectBaseURL), "/")
	if directURL == "" && c.HostURL == "" {
		directURL = strings.TrimRight(strings.TrimSpace(c.DirectBaseURL), "/")
	}
	if directURL != "" {
		return c.invokeDirect(ctx, directURL, pluginID, actionOrPath, payload, o)
	}
	return c.invokeViaHost(ctx, pluginID, actionOrPath, payload, o)
}

// InvokeJSON invokes a plugin and decodes the response body JSON into out (when out != nil).
func (c *PluginInvokeClient) InvokeJSON(
	ctx context.Context,
	pluginID, actionOrPath string,
	payload any,
	out any,
	opts *InvokeOptions,
) (*PluginInvokeResponse, error) {
	resp, err := c.Invoke(ctx, pluginID, actionOrPath, payload, opts)
	if err != nil {
		return resp, err
	}
	if out != nil {
		body := strings.TrimSpace(resp.Body())
		if body == "" {
			return resp, fmt.Errorf("plugin invoke %s %s returned empty body", pluginID, actionOrPath)
		}
		if err := json.Unmarshal([]byte(body), out); err != nil {
			return resp, fmt.Errorf("plugin invoke %s %s decode response: %w", pluginID, actionOrPath, err)
		}
	}
	return resp, nil
}

// InvokeDirect calls a plugin's internal local URL directly without going through the host proxy.
func (c *PluginInvokeClient) InvokeDirect(
	ctx context.Context,
	baseURL, method, path string,
	payload any,
	opts *InvokeOptions,
) (*PluginInvokeResponse, error) {
	o := InvokeOptions{}
	if opts != nil {
		o = *opts
	}
	o.DirectBaseURL = baseURL
	if method != "" {
		o.Method = method
	}
	return c.Invoke(ctx, "", path, payload, &o)
}

// InvokeDirectJSON calls a plugin's internal local URL directly and decodes the JSON response into out.
func (c *PluginInvokeClient) InvokeDirectJSON(
	ctx context.Context,
	baseURL, method, path string,
	payload any,
	out any,
	opts *InvokeOptions,
) (*PluginInvokeResponse, error) {
	o := InvokeOptions{}
	if opts != nil {
		o = *opts
	}
	o.DirectBaseURL = baseURL
	if method != "" {
		o.Method = method
	}
	return c.InvokeJSON(ctx, "", path, payload, out, &o)
}

func (c *PluginInvokeClient) invokeViaHost(
	ctx context.Context,
	pluginID, actionOrPath string,
	payload any,
	opts InvokeOptions,
) (*PluginInvokeResponse, error) {
	pluginID = strings.TrimSpace(pluginID)
	actionOrPath = strings.TrimSpace(actionOrPath)
	if pluginID == "" {
		return nil, fmt.Errorf("pluginId is required")
	}
	if actionOrPath == "" {
		return nil, fmt.Errorf("actionOrPath is required")
	}
	if c.HostURL == "" {
		return nil, fmt.Errorf("HostURL is not configured")
	}

	payloadStr, hasPayload, err := encodePayloadString(payload)
	if err != nil {
		return nil, fmt.Errorf("encode invoke payload: %w", err)
	}

	method := strings.ToUpper(strings.TrimSpace(opts.Method))
	if method == "" {
		if hasPayload {
			method = http.MethodPost
		} else {
			method = http.MethodGet
		}
	}

	contentType := strings.TrimSpace(opts.ContentType)
	if contentType == "" && hasPayload {
		contentType = "application/json"
	}

	fwdHeaders := cloneHeaders(opts.Headers)
	if opts.IdempotencyKey != "" {
		if fwdHeaders == nil {
			fwdHeaders = make(map[string]string, 1)
		}
		fwdHeaders[HeaderIdempotencyKey] = opts.IdempotencyKey
	}

	envelope := PluginInvokeRequest{
		PluginID:     pluginID,
		ActionOrPath: actionOrPath,
		Method:       method,
		Payload:      payloadStr,
		ContentType:  contentType,
		Headers:      fwdHeaders,
		CallerAuth:   strings.TrimSpace(opts.CallerAuth),
		MaxRetries:   opts.MaxRetries,
	}
	reqBytes, err := json.Marshal(envelope)
	if err != nil {
		return nil, fmt.Errorf("marshal invoke envelope: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.HostURL+defaultInvokePath, bytes.NewReader(reqBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	c.applyAuthAndMetaHeaders(req, opts)

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxInvokeResponseBytes))
	if err != nil {
		return nil, err
	}

	var parsed PluginInvokeResponse
	decoded := json.Unmarshal(rawBody, &parsed) == nil && (parsed.StatusCode != 0 || parsed.Success || parsed.Error != "" || parsed.Output != "" || parsed.Payload != "")

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(rawBody))
		if len(msg) > maxErrorSnippetBytes {
			msg = msg[:maxErrorSnippetBytes]
		}
		if decoded && parsed.Error != "" {
			msg = parsed.Error
		}
		if !decoded {
			parsed = PluginInvokeResponse{
				Success:    false,
				StatusCode: resp.StatusCode,
				Error:      msg,
				Output:     string(rawBody),
			}
		}
		return &parsed, &PluginInvokeError{
			PluginID:     pluginID,
			ActionOrPath: actionOrPath,
			StatusCode:   resp.StatusCode,
			Message:      msg,
			Body:         string(rawBody),
		}
	}

	if !decoded {
		parsed = PluginInvokeResponse{
			Success:     true,
			StatusCode:  resp.StatusCode,
			Output:      string(rawBody),
			ContentType: resp.Header.Get("Content-Type"),
		}
		return &parsed, nil
	}

	if !parsed.Success || (parsed.StatusCode >= 400) {
		status := parsed.StatusCode
		if status == 0 {
			status = http.StatusBadGateway
		}
		msg := parsed.Error
		if msg == "" {
			msg = strings.TrimSpace(parsed.Body())
			if len(msg) > maxErrorSnippetBytes {
				msg = msg[:maxErrorSnippetBytes]
			}
		}
		return &parsed, &PluginInvokeError{
			PluginID:     pluginID,
			ActionOrPath: actionOrPath,
			StatusCode:   status,
			Message:      msg,
			Body:         parsed.Body(),
		}
	}

	return &parsed, nil
}

func (c *PluginInvokeClient) invokeDirect(
	ctx context.Context,
	baseURL, pluginID, path string,
	payload any,
	opts InvokeOptions,
) (*PluginInvokeResponse, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, fmt.Errorf("path is required")
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}

	payloadStr, hasPayload, err := encodePayloadString(payload)
	if err != nil {
		return nil, fmt.Errorf("encode direct payload: %w", err)
	}

	method := strings.ToUpper(strings.TrimSpace(opts.Method))
	if method == "" {
		if hasPayload {
			method = http.MethodPost
		} else {
			method = http.MethodGet
		}
	}

	var bodyReader io.Reader
	if hasPayload {
		bodyReader = strings.NewReader(payloadStr)
	}

	req, err := http.NewRequestWithContext(ctx, method, baseURL+path, bodyReader)
	if err != nil {
		return nil, err
	}

	contentType := strings.TrimSpace(opts.ContentType)
	if contentType == "" && hasPayload {
		contentType = "application/json"
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}

	for k, v := range opts.Headers {
		if strings.TrimSpace(k) != "" {
			req.Header.Set(k, v)
		}
	}
	c.applyAuthAndMetaHeaders(req, opts)

	start := time.Now()
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxInvokeResponseBytes))
	if err != nil {
		return nil, err
	}
	elapsedMs := float64(time.Since(start).Microseconds()) / 1000.0

	out := &PluginInvokeResponse{
		Success:     resp.StatusCode >= 200 && resp.StatusCode < 300,
		StatusCode:  resp.StatusCode,
		Output:      string(rawBody),
		ContentType: resp.Header.Get("Content-Type"),
		DurationMs:  elapsedMs,
	}

	if !out.Success {
		msg := strings.TrimSpace(string(rawBody))
		if len(msg) > maxErrorSnippetBytes {
			msg = msg[:maxErrorSnippetBytes]
		}
		out.Error = msg
		target := pluginID
		if target == "" {
			target = baseURL
		}
		return out, &PluginInvokeError{
			PluginID:     target,
			ActionOrPath: path,
			StatusCode:   resp.StatusCode,
			Message:      msg,
			Body:         string(rawBody),
		}
	}
	return out, nil
}

func (c *PluginInvokeClient) applyAuthAndMetaHeaders(req *http.Request, opts InvokeOptions) {
	secret := strings.TrimSpace(opts.InternalSecret)
	if secret == "" {
		secret = c.InternalSecret
	}
	if secret != "" && req.Header.Get(HeaderInternalSecret) == "" {
		req.Header.Set(HeaderInternalSecret, secret)
	}

	bearer := strings.TrimSpace(opts.BearerToken)
	if bearer == "" {
		bearer = c.BearerToken
	}
	if bearer != "" && req.Header.Get("Authorization") == "" {
		if strings.HasPrefix(strings.ToLower(bearer), "bearer ") {
			req.Header.Set("Authorization", bearer)
		} else {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
	}

	caller := strings.TrimSpace(opts.CallerPlugin)
	if caller == "" {
		caller = c.CallerPlugin
	}
	if caller != "" && req.Header.Get(HeaderCallerPlugin) == "" {
		req.Header.Set(HeaderCallerPlugin, caller)
	}

	if opts.IdempotencyKey != "" && req.Header.Get(HeaderIdempotencyKey) == "" {
		req.Header.Set(HeaderIdempotencyKey, opts.IdempotencyKey)
	}
}

func encodePayloadString(payload any) (string, bool, error) {
	if payload == nil {
		return "", false, nil
	}
	switch v := payload.(type) {
	case string:
		return v, true, nil
	case []byte:
		return string(v), true, nil
	case json.RawMessage:
		return string(v), true, nil
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return "", false, err
		}
		return string(b), true, nil
	}
}

func cloneHeaders(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		if strings.TrimSpace(k) != "" {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
