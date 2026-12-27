// Package tts provides a narrow client for the co-located local-tts plugin.
package tts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const DefaultBaseURL = "http://127.0.0.1:18123"

// Client talks to the co-located local-tts service over loopback.
type Client struct {
	BaseURL string
	HTTP    *http.Client
}

// NewClient constructs a local-tts client with sensible timeouts.
func NewClient(baseURL string) *Client {
	if strings.TrimSpace(baseURL) == "" {
		baseURL = DefaultBaseURL
	}
	return &Client{
		BaseURL: strings.TrimRight(baseURL, "/"),
		HTTP:    &http.Client{Timeout: 30 * time.Second},
	}
}

// Available probes local-tts /health.
func (c *Client) Available(ctx context.Context) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/health", nil)
	if err != nil {
		return false
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

// Synthesize calls local-tts OpenAI-compatible /v1/audio/speech (or fallback /api/synthesize)
// and returns raw audio bytes plus content-type.
func (c *Client) Synthesize(ctx context.Context, text, voice string, speed float64) ([]byte, string, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, "", errors.New("text is required")
	}
	if len([]rune(text)) > 1500 {
		text = string([]rune(text)[:1500])
	}
	if speed <= 0 {
		speed = 1.0
	}
	payload := map[string]any{
		"input": text,
		"text":  text,
		"voice": voice,
		"speed": speed,
	}
	body, _ := json.Marshal(payload)

	for _, ep := range []string{"/v1/audio/speech", "/api/synthesize"} {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+ep, bytes.NewReader(body))
		if err != nil {
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := c.HTTP.Do(req)
		if err != nil {
			continue
		}
		data, readErr := io.ReadAll(io.LimitReader(resp.Body, 10*1024*1024))
		ct := resp.Header.Get("Content-Type")
		resp.Body.Close()
		if readErr == nil && resp.StatusCode >= 200 && resp.StatusCode < 300 && len(data) > 0 && strings.Contains(ct, "audio") {
			return data, ct, nil
		}
	}
	return nil, "", fmt.Errorf("local-tts synthesis unavailable at %s", c.BaseURL)
}
