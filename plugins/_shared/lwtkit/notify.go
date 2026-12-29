package lwtkit

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"time"
)

// NotifyClient pushes confirmed, deduplicated alerts to LWT's notify-center (:18102).
type NotifyClient struct {
	BaseURL    string
	Source     string
	HTTPClient *http.Client
}

func NewNotifyClient(source string) *NotifyClient {
	base := strings.TrimRight(os.Getenv("NOTIFY_CENTER_URL"), "/")
	if base == "" {
		base = "http://127.0.0.1:18102"
	}
	return &NotifyClient{
		BaseURL:    base,
		Source:     source,
		HTTPClient: &http.Client{Timeout: 5 * time.Second},
	}
}

func (n *NotifyClient) SendAlert(ctx context.Context, severity, title, body, dedupKey string) error {
	payload, _ := json.Marshal(map[string]any{
		"source":   n.Source,
		"severity": severity,
		"title":    title,
		"body":     body,
		"dedupKey": dedupKey,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.BaseURL+"/api/events", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := n.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return nil
}
