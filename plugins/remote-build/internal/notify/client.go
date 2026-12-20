package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

// Client dispatches alerts to notify-center and optional AI diagnosis to ui-assistant/agents-hub
// via the LWT host transparent interop gateway.
type Client struct {
	hostBaseURL string
	secret      string
	httpClient  *http.Client

	mu        sync.Mutex
	lastAlert map[string]time.Time
	cooldown  time.Duration
}

// NewClient initializes a client from LWT host interop environment variables.
func NewClient() *Client {
	return &Client{
		hostBaseURL: strings.TrimRight(os.Getenv("LWT_HOST_INTERNAL_URL"), "/"),
		secret:      os.Getenv("LWT_INTERNAL_SECRET"),
		httpClient:  &http.Client{Timeout: 8 * time.Second},
		lastAlert:   make(map[string]time.Time),
		cooldown:    15 * time.Minute,
	}
}

// Configured reports whether LWT host interop credentials are available.
func (c *Client) Configured() bool {
	return c.hostBaseURL != "" && c.secret != ""
}

// HostBaseURL returns the configured LWT host internal base URL.
func (c *Client) HostBaseURL() string {
	return c.hostBaseURL
}

// Secret returns the plugin internal secret for host broker calls.
func (c *Client) Secret() string {
	return c.secret
}

// Send sends a deduplicated notification to notify-center (/api/v1/notify).
// Returns (sent, err). If suppressed by cooldown, returns (false, nil).
func (c *Client) Send(ctx context.Context, title, body, severity, dedupeKey string, tags []string, bypassCooldown bool) (bool, error) {
	if !c.Configured() {
		return false, fmt.Errorf("未检测到宿主互调环境（LWT_HOST_INTERNAL_URL / LWT_INTERNAL_SECRET）")
	}

	if !bypassCooldown && dedupeKey != "" {
		c.mu.Lock()
		if last, ok := c.lastAlert[dedupeKey]; ok && time.Since(last) < c.cooldown {
			c.mu.Unlock()
			return false, nil
		}
		c.lastAlert[dedupeKey] = time.Now()
		c.mu.Unlock()
	}

	payloadJSON, err := json.Marshal(map[string]any{
		"title":     title,
		"body":      body,
		"severity":  severity,
		"tags":      tags,
		"dedupeKey": dedupeKey,
		"source":    "remote-build",
	})
	if err != nil {
		return false, err
	}
	_, err = c.InvokePlugin(ctx, "notify-center", "/api/v1/notify", string(payloadJSON))
	if err != nil {
		return false, err
	}
	return true, nil
}

// InvokePlugin calls another LWT plugin via POST /api/Plugins/Invoke.
func (c *Client) InvokePlugin(ctx context.Context, pluginID, actionOrPath, payloadJSON string) (string, error) {
	if !c.Configured() {
		return "", fmt.Errorf("未检测到宿主互调环境（LWT_HOST_INTERNAL_URL / LWT_INTERNAL_SECRET）")
	}
	invokeBody, err := json.Marshal(map[string]any{
		"pluginId":     pluginID,
		"actionOrPath": actionOrPath,
		"payload":      payloadJSON,
	})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.hostBaseURL+"/api/Plugins/Invoke", bytes.NewReader(invokeBody))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.secret)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("%s 返回 HTTP %d: %s", pluginID, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var env struct {
		Success    bool   `json:"success"`
		StatusCode int    `json:"statusCode"`
		Output     string `json:"output"`
	}
	if err := json.Unmarshal(body, &env); err == nil {
		if !env.Success {
			return "", fmt.Errorf("%s 调用失败 (HTTP %d): %s", pluginID, env.StatusCode, strings.TrimSpace(env.Output))
		}
		return env.Output, nil
	}
	return string(body), nil
}

// RequestAIDiagnosis sends strictly scrubbed build error context to ai-gateway / ui-assistant for triage.
// Gracefully returns a descriptive error if no AI plugin is running or authorized.
func (c *Client) RequestAIDiagnosis(ctx context.Context, projectName, errorClass string, scrubbedContext string) (string, error) {
	if !c.Configured() {
		return "", fmt.Errorf("未配置宿主互调环境，无法发起 AI 诊断")
	}
	prompt := fmt.Sprintf(
		"请作为资深 DevOps/构建工程师，基于以下已脱敏的远程构建失败日志摘要，用简洁中文给出：1) 最可能的根本原因；2) 2-3 条具体修复建议；3) 需要排查的环境项。\n\n项目：%s\n异常分类：%s\n\n日志摘要：\n%s",
		projectName, errorClass, scrubbedContext,
	)

	// Try ai-gateway OpenAI-compatible chat endpoint first, then ui-assistant fallback.
	payload, _ := json.Marshal(map[string]any{
		"messages": []map[string]string{
			{"role": "system", "content": "你是精炼准确的远程构建故障诊断助手。"},
			{"role": "user", "content": prompt},
		},
		"temperature": 0.2,
		"max_tokens":  600,
	})
	if out, err := c.InvokePlugin(ctx, "ai-gateway", "/v1/chat/completions", string(payload)); err == nil {
		var parsed struct {
			Choices []struct {
				Message struct {
					Content string `json:"content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(out), &parsed) == nil && len(parsed.Choices) > 0 && strings.TrimSpace(parsed.Choices[0].Message.Content) != "" {
			return strings.TrimSpace(parsed.Choices[0].Message.Content), nil
		}
	}

	// Fallback to ui-assistant if available.
	uaPayload, _ := json.Marshal(map[string]any{"message": prompt})
	if out, err := c.InvokePlugin(ctx, "ui-assistant", "/api/diagnose", string(uaPayload)); err == nil && strings.TrimSpace(out) != "" {
		return strings.TrimSpace(out), nil
	}

	return "", fmt.Errorf("未检测到可用且已授权的 AI 诊断插件（ai-gateway / ui-assistant），已保留本地根因摘要")
}
