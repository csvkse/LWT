// Package interop is a small HTTP client for the LWT host transparent plugin
// gateway (POST /api/Plugins/Invoke). It lets agents-hub call the resident
// ui-assistant plugin through the host without knowing its private port or
// control token.
//
// Request bodies can carry model API keys and MCP secrets, so this package
// never logs payloads and error messages never echo the request body.
package interop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Target and source identifiers used by the gateway contract.
const (
	TargetUIAssistant = "ui-assistant"
	SourceAgentsHub   = "agents-hub"

	pathStatus      = "api/internal/integration/status"
	pathModelApply  = "api/internal/integration/model/apply"
	pathModelRest   = "api/internal/integration/model/restore"
	pathMCPSync     = "api/internal/integration/mcp/sync"
	pathMCPRefresh  = "api/internal/integration/mcp/refresh"
	pathMCPClear    = "api/internal/integration/mcp/clear"
	invokePath      = "/api/Plugins/Invoke"
	secretHeader    = "X-LWT-Internal-Secret"
	contentTypeJSON = "application/json"
)

// Error codes surfaced to callers and the console.
const (
	CodeNotConfigured = "INTEROP_NOT_CONFIGURED"
	CodeUnauthorized  = "INTEROP_UNAUTHORIZED"
	CodeUnavailable   = "INTEROP_UNAVAILABLE"
	CodeBadResponse   = "INTEROP_BAD_RESPONSE"
	CodeTooLarge      = "INTEROP_RESPONSE_TOO_LARGE"
	CodeFailed        = "INTEROP_FAILED"
)

// Timeouts enforced per operation, matching the integration plan.
const (
	timeoutStatus = 2 * time.Second
	timeoutModel  = 8 * time.Second
	timeoutMCP    = 15 * time.Second
	// maxResponseBytes caps the host envelope (and the wrapped target body).
	maxResponseBytes = 1 << 20
	// maxErrorMessageBytes keeps host/plugin error text bounded.
	maxErrorMessageBytes = 512
)

// IntegrationError is a typed failure returned by the gateway or the target
// plugin. It carries only codes, HTTP status and a bounded message; payloads
// and credentials are never included.
type IntegrationError struct {
	Code    string
	Message string
	Status  int
}

func (e *IntegrationError) Error() string {
	if e == nil {
		return ""
	}
	code := e.Code
	if code == "" {
		code = CodeFailed
	}
	switch {
	case e.Status > 0 && e.Message != "":
		return fmt.Sprintf("%s (HTTP %d): %s", code, e.Status, e.Message)
	case e.Status > 0:
		return fmt.Sprintf("%s (HTTP %d)", code, e.Status)
	case e.Message != "":
		return fmt.Sprintf("%s: %s", code, e.Message)
	default:
		return code
	}
}

// IsCode reports whether err is an IntegrationError with the given code.
func IsCode(err error, code string) bool {
	var ie *IntegrationError
	if errors.As(err, &ie) {
		return ie.Code == code
	}
	return false
}

// Client talks to the host transparent interop gateway.
type Client struct {
	// BaseURL is the host internal origin, for example http://127.0.0.1:5270.
	BaseURL string
	// Secret is this plugin's own LWT_INTERNAL_SECRET.
	Secret string
	// HTTP is optional; tests may inject a client with custom transport.
	HTTP *http.Client
}

// NewFromEnv builds a client from LWT_HOST_INTERNAL_URL (falling back to
// LWT_HOST_INTERNAL_PORT) and LWT_INTERNAL_SECRET.
func NewFromEnv() (*Client, error) {
	base := strings.TrimSpace(os.Getenv("LWT_HOST_INTERNAL_URL"))
	if base == "" {
		if port := strings.TrimSpace(os.Getenv("LWT_HOST_INTERNAL_PORT")); port != "" {
			base = "http://127.0.0.1:" + port
		}
	}
	secret := strings.TrimSpace(os.Getenv("LWT_INTERNAL_SECRET"))
	if base == "" || secret == "" {
		return nil, &IntegrationError{
			Code:    CodeNotConfigured,
			Message: "宿主互调网关未配置（缺少 LWT_HOST_INTERNAL_URL 或 LWT_INTERNAL_SECRET）",
		}
	}
	client := &Client{BaseURL: strings.TrimRight(base, "/"), Secret: secret, HTTP: &http.Client{}}
	if _, err := validateBaseURL(client.BaseURL); err != nil {
		return nil, err
	}
	return client, nil
}

func validateBaseURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Host == "" {
		return nil, &IntegrationError{Code: CodeNotConfigured, Message: "宿主互调网关地址无效"}
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, &IntegrationError{Code: CodeNotConfigured, Message: "宿主互调网关仅支持 http/https"}
	}
	host := parsed.Hostname()
	if ip := net.ParseIP(host); ip != nil {
		if !ip.IsLoopback() {
			return nil, &IntegrationError{Code: CodeNotConfigured, Message: "宿主互调网关仅允许回环地址"}
		}
		return parsed, nil
	}
	if !strings.EqualFold(host, "localhost") {
		return nil, &IntegrationError{Code: CodeNotConfigured, Message: "宿主互调网关仅允许回环地址"}
	}
	return parsed, nil
}

// Result is the successful target response carried in the host envelope.
type Result struct {
	StatusCode int
	Output     string
}

type invokeEnvelope struct {
	PluginID    string `json:"pluginId"`
	ActionOrPath string `json:"actionOrPath"`
	Payload     string `json:"payload"`
	ContentType string `json:"contentType"`
}

type invokeResponse struct {
	Success    bool   `json:"success"`
	StatusCode int    `json:"statusCode"`
	Output     string `json:"output"`
	Error      string `json:"error"`
}

type remoteErrorBody struct {
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// Invoke calls POST {BaseURL}/api/Plugins/Invoke for the given target plugin
// and endpoint. The payload is always serialized as JSON and sent as a string
// so the host broker forwards it as POST (read actions included).
func (c *Client) Invoke(ctx context.Context, targetPlugin, actionOrPath string, payload any) (Result, error) {
	if c == nil || strings.TrimSpace(c.BaseURL) == "" || strings.TrimSpace(c.Secret) == "" {
		return Result{}, &IntegrationError{
			Code:    CodeNotConfigured,
			Message: "宿主互调网关未配置（缺少 LWT_HOST_INTERNAL_URL 或 LWT_INTERNAL_SECRET）",
		}
	}
	if _, err := validateBaseURL(c.BaseURL); err != nil {
		return Result{}, err
	}
	targetPlugin = strings.TrimSpace(targetPlugin)
	actionOrPath = strings.TrimLeft(strings.TrimSpace(actionOrPath), "/")
	if targetPlugin == "" || actionOrPath == "" {
		return Result{}, &IntegrationError{Code: CodeFailed, Message: "目标插件或路径为空"}
	}
	if ctx == nil {
		ctx = context.Background()
	}

	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return Result{}, &IntegrationError{Code: CodeFailed, Message: "无法序列化互调请求"}
	}
	if payload == nil || len(bytes.TrimSpace(payloadJSON)) == 0 || string(bytes.TrimSpace(payloadJSON)) == "null" {
		payloadJSON = []byte("{}")
	}
	envelopeRaw, err := json.Marshal(invokeEnvelope{
		PluginID:     targetPlugin,
		ActionOrPath: actionOrPath,
		Payload:      string(payloadJSON),
		ContentType:  contentTypeJSON,
	})
	if err != nil {
		return Result{}, &IntegrationError{Code: CodeFailed, Message: "无法构造互调请求"}
	}

	endpoint := strings.TrimRight(c.BaseURL, "/") + invokePath
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(envelopeRaw))
	if err != nil {
		return Result{}, &IntegrationError{Code: CodeFailed, Message: "无法创建互调请求"}
	}
	req.Header.Set("Content-Type", contentTypeJSON)
	req.Header.Set(secretHeader, c.Secret)

	httpClient := c.HTTP
	if httpClient == nil {
		httpClient = &http.Client{}
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return Result{}, &IntegrationError{Code: CodeUnavailable, Message: "调用宿主互调网关超时"}
		}
		return Result{}, &IntegrationError{Code: CodeUnavailable, Message: "无法连接宿主互调网关"}
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return Result{}, &IntegrationError{Code: CodeBadResponse, Status: resp.StatusCode, Message: "读取宿主互调响应失败"}
	}
	if len(body) > maxResponseBytes {
		return Result{}, &IntegrationError{Code: CodeTooLarge, Status: resp.StatusCode, Message: "宿主互调响应超过 1 MiB 上限"}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if ie := parseRemoteError(resp.StatusCode, body); ie != nil {
			return Result{}, ie
		}
		return Result{}, &IntegrationError{Code: CodeFailed, Status: resp.StatusCode, Message: "宿主互调网关返回错误"}
	}

	var env invokeResponse
	if err := json.Unmarshal(body, &env); err != nil {
		return Result{}, &IntegrationError{Code: CodeBadResponse, Status: resp.StatusCode, Message: "宿主互调网关响应不是有效 JSON"}
	}
	effectiveStatus := env.StatusCode
	if effectiveStatus == 0 {
		effectiveStatus = resp.StatusCode
	}
	if !env.Success || effectiveStatus < 200 || effectiveStatus >= 300 {
		if ie := parseRemoteError(effectiveStatus, []byte(env.Output)); ie != nil {
			return Result{}, ie
		}
		msg := strings.TrimSpace(env.Error)
		if msg == "" {
			msg = truncateMessage(strings.TrimSpace(env.Output))
		}
		if msg == "" {
			msg = "目标插件返回错误"
		}
		return Result{}, &IntegrationError{Code: CodeFailed, Status: effectiveStatus, Message: msg}
	}
	return Result{StatusCode: effectiveStatus, Output: env.Output}, nil
}

func parseRemoteError(status int, raw []byte) *IntegrationError {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	var remote remoteErrorBody
	if err := json.Unmarshal(raw, &remote); err != nil || remote.Error == nil {
		return nil
	}
	code := strings.TrimSpace(remote.Error.Code)
	if code == "" {
		code = CodeFailed
	}
	msg := truncateMessage(strings.TrimSpace(remote.Error.Message))
	return &IntegrationError{Code: code, Message: msg, Status: status}
}

func truncateMessage(value string) string {
	if len(value) > maxErrorMessageBytes {
		return value[:maxErrorMessageBytes]
	}
	return value
}

func (r Result) decode(target any) error {
	if err := json.Unmarshal([]byte(r.Output), target); err != nil {
		return &IntegrationError{Code: CodeBadResponse, Status: r.StatusCode, Message: "目标插件响应格式无效"}
	}
	return nil
}

// ModelStatus is the non-secret model view returned by ui-assistant.
type ModelStatus struct {
	ManagedBy     string `json:"managedBy"`
	Provider      string `json:"provider"`
	BaseURL       string `json:"baseUrl"`
	Model         string `json:"model"`
	ContextWindow int    `json:"contextWindow"`
	HasKey        bool   `json:"hasKey"`
	Revision      string `json:"revision"`
	Applied       bool   `json:"applied,omitempty"`
}

// MCPServerStatus is the runtime state of one MCP server.
type MCPServerStatus struct {
	ID        string `json:"id"`
	Transport string `json:"transport"`
	Status    string `json:"status"`
	ToolCount int    `json:"toolCount"`
	ErrorCode string `json:"errorCode"`
}

// MCPStatus is the MCP section of the integration status response.
type MCPStatus struct {
	ManagedBy   string            `json:"managedBy"`
	Revision    string            `json:"revision"`
	ServerCount int               `json:"serverCount"`
	ToolCount   int               `json:"toolCount"`
	Servers     []MCPServerStatus `json:"servers"`
}

// Status is the full non-secret plugin status.
type Status struct {
	OK      bool      `json:"ok"`
	Plugin  string    `json:"plugin"`
	Version string    `json:"version"`
	Model   ModelStatus `json:"model"`
	MCP     MCPStatus   `json:"mcp"`
}

// ApplyModelRequest is the payload for model/apply.
type ApplyModelRequest struct {
	Source        string `json:"source"`
	ProfileID     string `json:"profileId"`
	Provider      string `json:"provider"`
	BaseURL       string `json:"baseUrl"`
	Model         string `json:"model"`
	ContextWindow int    `json:"contextWindow,omitempty"`
	APIKey        string `json:"apiKey,omitempty"`
	ClearKey      bool   `json:"clearKey"`
}

// RestoreResponse is the payload returned by model/restore.
type RestoreResponse struct {
	OK       bool         `json:"ok"`
	Restored bool         `json:"restored"`
	Model    *ModelStatus `json:"model,omitempty"`
}

// MCPServer is one server entry in an MCP sync snapshot.
type MCPServer struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Transport   string            `json:"transport"`
	Command     string            `json:"command,omitempty"`
	Args        []string          `json:"args,omitempty"`
	URL         string            `json:"url,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
}

// MCPSyncRequest is the payload for mcp/sync.
type MCPSyncRequest struct {
	Source   string      `json:"source"`
	Revision string      `json:"revision"`
	Servers  []MCPServer `json:"servers"`
}

// MCPSyncResponse is the payload returned by mcp/sync and mcp/refresh.
type MCPSyncResponse struct {
	OK        bool              `json:"ok"`
	Revision  string            `json:"revision"`
	Unchanged bool              `json:"unchanged"`
	Saved     int               `json:"saved"`
	Removed   int               `json:"removed"`
	Servers   []MCPServerStatus `json:"servers"`
	ToolCount int               `json:"toolCount"`
}

// ClearResponse is the payload returned by mcp/clear.
type ClearResponse struct {
	OK      bool `json:"ok"`
	Removed int  `json:"removed"`
}

// Status probes ui-assistant through the gateway with a 2s timeout.
func (c *Client) Status(ctx context.Context) (Status, error) {
	ctx, cancel := context.WithTimeout(contextOrBackground(ctx), timeoutStatus)
	defer cancel()
	res, err := c.Invoke(ctx, TargetUIAssistant, pathStatus, struct{}{})
	if err != nil {
		return Status{}, err
	}
	var out Status
	if err := res.decode(&out); err != nil {
		return Status{}, err
	}
	return out, nil
}

// ApplyModel pushes a model profile to ui-assistant with an 8s timeout.
func (c *Client) ApplyModel(ctx context.Context, req ApplyModelRequest) (ModelStatus, error) {
	ctx, cancel := context.WithTimeout(contextOrBackground(ctx), timeoutModel)
	defer cancel()
	if strings.TrimSpace(req.Source) == "" {
		req.Source = SourceAgentsHub
	}
	if strings.TrimSpace(req.Provider) == "" {
		req.Provider = "openai-compatible"
	}
	res, err := c.Invoke(ctx, TargetUIAssistant, pathModelApply, req)
	if err != nil {
		return ModelStatus{}, err
	}
	var out ModelStatus
	if err := res.decode(&out); err != nil {
		return ModelStatus{}, err
	}
	return out, nil
}

// RestoreModel asks ui-assistant to restore its pre-management model config.
func (c *Client) RestoreModel(ctx context.Context) (RestoreResponse, error) {
	ctx, cancel := context.WithTimeout(contextOrBackground(ctx), timeoutModel)
	defer cancel()
	res, err := c.Invoke(ctx, TargetUIAssistant, pathModelRest, map[string]string{"source": SourceAgentsHub})
	if err != nil {
		return RestoreResponse{}, err
	}
	var out RestoreResponse
	if err := res.decode(&out); err != nil {
		return RestoreResponse{}, err
	}
	return out, nil
}

// SyncMCP pushes a complete MCP snapshot with a 15s timeout.
func (c *Client) SyncMCP(ctx context.Context, req MCPSyncRequest) (MCPSyncResponse, error) {
	ctx, cancel := context.WithTimeout(contextOrBackground(ctx), timeoutMCP)
	defer cancel()
	if strings.TrimSpace(req.Source) == "" {
		req.Source = SourceAgentsHub
	}
	if req.Servers == nil {
		req.Servers = []MCPServer{}
	}
	res, err := c.Invoke(ctx, TargetUIAssistant, pathMCPSync, req)
	if err != nil {
		return MCPSyncResponse{}, err
	}
	var out MCPSyncResponse
	if err := res.decode(&out); err != nil {
		return MCPSyncResponse{}, err
	}
	return out, nil
}

// RefreshMCP forces ui-assistant to redial its MCP servers.
func (c *Client) RefreshMCP(ctx context.Context) (MCPSyncResponse, error) {
	ctx, cancel := context.WithTimeout(contextOrBackground(ctx), timeoutMCP)
	defer cancel()
	res, err := c.Invoke(ctx, TargetUIAssistant, pathMCPRefresh, map[string]string{"source": SourceAgentsHub})
	if err != nil {
		return MCPSyncResponse{}, err
	}
	var out MCPSyncResponse
	if err := res.decode(&out); err != nil {
		return MCPSyncResponse{}, err
	}
	return out, nil
}

// ClearMCP removes every agents-hub managed MCP server from ui-assistant.
func (c *Client) ClearMCP(ctx context.Context) (ClearResponse, error) {
	ctx, cancel := context.WithTimeout(contextOrBackground(ctx), timeoutMCP)
	defer cancel()
	res, err := c.Invoke(ctx, TargetUIAssistant, pathMCPClear, map[string]string{"source": SourceAgentsHub})
	if err != nil {
		return ClearResponse{}, err
	}
	var out ClearResponse
	if err := res.decode(&out); err != nil {
		return ClearResponse{}, err
	}
	return out, nil
}

func contextOrBackground(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}
