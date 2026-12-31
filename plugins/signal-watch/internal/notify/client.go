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

type AlertRecord struct {
	ID        string    `json:"id"`
	DedupeKey string    `json:"dedupeKey"`
	Severity  string    `json:"severity"`
	Title     string    `json:"title"`
	Message   string    `json:"message"`
	Delivered bool      `json:"delivered"`
	Error     string    `json:"error,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// Client dispatches alerts via LWT Host standard inter-plugin invoke:
// POST ${LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke -> notify-center /api/v1/notify
// with X-LWT-Internal-Secret and dedupeKey (R1).
type Client struct {
	hostURL string
	secret  string
	httpCli *http.Client

	mu      sync.RWMutex
	history []AlertRecord
}

func NewClient() *Client {
	hostURL := strings.TrimRight(os.Getenv("LWT_HOST_INTERNAL_URL"), "/")
	if hostURL == "" {
		hostURL = "http://127.0.0.1:5270"
	}
	return &Client{
		hostURL: hostURL,
		secret:  os.Getenv("LWT_INTERNAL_SECRET"),
		httpCli: &http.Client{Timeout: 8 * time.Second},
	}
}

func (c *Client) SendAlert(ctx context.Context, dedupeKey, severity, title, message string) AlertRecord {
	rec := AlertRecord{
		ID:        fmt.Sprintf("al-%d", time.Now().UTC().UnixNano()),
		DedupeKey: dedupeKey,
		Severity:  severity,
		Title:     title,
		Message:   message,
		CreatedAt: time.Now().UTC(),
	}

	if c.secret == "" {
		rec.Error = "LWT_INTERNAL_SECRET not configured (recorded locally)"
		c.appendHistory(rec)
		return rec
	}

	invokeBody := map[string]any{
		"pluginId":     "notify-center",
		"actionOrPath": "/api/v1/notify",
		"method":       "POST",
		"body": map[string]any{
			"source":    "signal-watch",
			"severity":  severity,
			"title":     title,
			"message":   message,
			"dedupeKey": dedupeKey,
		},
	}
	data, _ := json.Marshal(invokeBody)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.hostURL+"/api/Plugins/Invoke", bytes.NewReader(data))
	if err != nil {
		rec.Error = err.Error()
		c.appendHistory(rec)
		return rec
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.secret)
	req.Header.Set("X-LWT-Caller-Plugin", "signal-watch")

	resp, err := c.httpCli.Do(req)
	if err != nil {
		rec.Error = err.Error()
		c.appendHistory(rec)
		return rec
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 8192))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		rec.Delivered = true
	} else {
		rec.Error = fmt.Sprintf("host invoke status %d", resp.StatusCode)
	}
	c.appendHistory(rec)
	return rec
}

func (c *Client) appendHistory(rec AlertRecord) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.history = append([]AlertRecord{rec}, c.history...)
	if len(c.history) > 100 {
		c.history = c.history[:100]
	}
}

func (c *Client) ListHistory(limit int) []AlertRecord {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if limit <= 0 || limit > len(c.history) {
		limit = len(c.history)
	}
	out := make([]AlertRecord, limit)
	copy(out, c.history[:limit])
	return out
}

// OptionalAIGatewaySentiment calls ai-gateway (:18096) with a 15s timeout when SIGNAL_WATCH_AI_GATEWAY_KEY is set.
// Returns (score, quotes, true) on success, or (0, nil, false) to seamlessly fall back to 0-token lexicon mode.
func OptionalAIGatewaySentiment(ctx context.Context, topicName string, headlines []string) (float64, []string, bool) {
	key := strings.TrimSpace(os.Getenv("SIGNAL_WATCH_AI_GATEWAY_KEY"))
	if key == "" || len(headlines) == 0 {
		return 0, nil, false
	}
	endpoint := strings.TrimRight(os.Getenv("LWT_AI_GATEWAY_URL"), "/")
	if endpoint == "" {
		endpoint = "http://127.0.0.1:18096"
	}
	modelName := strings.TrimSpace(os.Getenv("SIGNAL_WATCH_AI_MODEL"))
	if modelName == "" {
		modelName = "default"
	}
	if len(headlines) > 12 {
		headlines = headlines[:12]
	}

	prompt := fmt.Sprintf("Topic: %s\nHeadlines:\n- %s\nReturn strict JSON {\"sentiment\": float(-1..1), \"evidence_quotes\": [string]}.", topicName, strings.Join(headlines, "\n- "))
	reqBody, _ := json.Marshal(map[string]any{
		"model": modelName,
		"messages": []map[string]string{
			{"role": "system", "content": "You are an objective signal analyst. Return only JSON."},
			{"role": "user", "content": prompt},
		},
		"temperature": 0.1,
	})

	tctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(tctx, http.MethodPost, endpoint+"/v1/chat/completions", bytes.NewReader(reqBody))
	if err != nil {
		return 0, nil, false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)

	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return 0, nil, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, nil, false
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return 0, nil, false
	}
	var completion struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if json.Unmarshal(raw, &completion) != nil || len(completion.Choices) == 0 {
		return 0, nil, false
	}
	var parsed struct {
		Sentiment      float64  `json:"sentiment"`
		EvidenceQuotes []string `json:"evidence_quotes"`
	}
	if json.Unmarshal([]byte(strings.TrimSpace(completion.Choices[0].Message.Content)), &parsed) != nil {
		return 0, nil, false
	}
	return parsed.Sentiment, parsed.EvidenceQuotes, true
}
