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
	"time"
)

// Client dispatches alerts to the built-in notify-center plugin via the host interop gateway.
type Client struct {
	hostBaseURL string
	secret      string
	httpClient  *http.Client
}

// NewClient reads LWT host interop environment variables.
func NewClient() *Client {
	return &Client{
		hostBaseURL: strings.TrimRight(os.Getenv("LWT_HOST_INTERNAL_URL"), "/"),
		secret:      os.Getenv("LWT_INTERNAL_SECRET"),
		httpClient:  &http.Client{Timeout: 5 * time.Second},
	}
}

// Configured reports whether host interop credentials are available.
func (c *Client) Configured() bool {
	return c.hostBaseURL != "" && c.secret != ""
}

// Send posts a notification to notify-center (/api/v1/notify).
func (c *Client) Send(ctx context.Context, title, body, severity, dedupeKey string, tags []string) error {
	if !c.Configured() {
		return fmt.Errorf("未检测到宿主互调环境（LWT_HOST_INTERNAL_URL / LWT_INTERNAL_SECRET）")
	}
	payloadJSON, err := json.Marshal(map[string]any{
		"title":     title,
		"body":      body,
		"severity":  severity,
		"tags":      tags,
		"dedupeKey": dedupeKey,
		"source":    "net-doctor",
	})
	if err != nil {
		return err
	}
	invokeBody, err := json.Marshal(map[string]any{
		"pluginId":     "notify-center",
		"actionOrPath": "/api/v1/notify",
		"payload":      string(payloadJSON),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.hostBaseURL+"/api/Plugins/Invoke", bytes.NewReader(invokeBody))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.secret)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("notify-center 返回 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}
