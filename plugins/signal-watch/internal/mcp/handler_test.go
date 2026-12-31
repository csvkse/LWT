package mcp

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lwt/plugins/signal-watch/internal/service"
)

func TestMCPAuthAndToolsListAndCall(t *testing.T) {
	svc, err := service.New(t.TempDir())
	if err != nil {
		t.Fatalf("service.New: %v", err)
	}
	defer svc.Close()

	const testSecret = "test-internal-secret-value-123"
	h := NewHandler(svc, testSecret)

	// 1. GET /mcp returns service metadata
	reqGet := httptest.NewRequest(http.MethodGet, "/mcp", nil)
	recGet := httptest.NewRecorder()
	h.ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET /mcp status=%d, want 200", recGet.Code)
	}

	// 2. POST /mcp without secret -> 401
	postRPC := func(secret string, payload any) *httptest.ResponseRecorder {
		b, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(b))
		if secret != "" {
			req.Header.Set("X-LWT-Internal-Secret", secret)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	if rec := postRPC("", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing secret status=%d, want 401", rec.Code)
	}
	if rec := postRPC("wrong-secret", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong secret status=%d, want 401", rec.Code)
	}

	// 3. Valid secret -> tools/list returns all 10 signal_* tools
	recList := postRPC(testSecret, map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	if recList.Code != http.StatusOK {
		t.Fatalf("tools/list status=%d, want 200", recList.Code)
	}
	var listResp struct {
		Result struct {
			Tools []toolDef `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode tools/list: %v", err)
	}
	if len(listResp.Result.Tools) != 10 {
		t.Fatalf("expected 10 signal_* tools, got %d", len(listResp.Result.Tools))
	}
	for _, td := range listResp.Result.Tools {
		if !strings.HasPrefix(td.Name, "signal_") {
			t.Fatalf("tool %q does not start with signal_", td.Name)
		}
	}

	// 4. tools/call: signal_upsert_source with loopback URL must be rejected by SSRF guard
	recSSRF := postRPC(testSecret, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "signal_upsert_source",
			"arguments": map[string]any{
				"source": map[string]any{
					"id":           "src-bad",
					"name":         "Bad Internal Source",
					"category":     "ai_models",
					"sourceFamily": "internal",
					"adapterType":  "web_rss",
					"config":       map[string]any{"feedUrl": "http://127.0.0.1:5270/secret"},
				},
			},
		},
	})
	var callResp struct {
		Result toolCallResult `json:"result"`
	}
	_ = json.Unmarshal(recSSRF.Body.Bytes(), &callResp)
	if !callResp.Result.IsError {
		t.Fatalf("expected SSRF loopback source to return isError=true")
	}

	// 5. tools/call: signal_trigger_fetch returns runId asynchronously
	recFetch := postRPC(testSecret, map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "signal_trigger_fetch",
			"arguments": map[string]any{},
		},
	})
	var fetchResp struct {
		Result toolCallResult `json:"result"`
	}
	_ = json.Unmarshal(recFetch.Body.Bytes(), &fetchResp)
	if fetchResp.Result.IsError || !strings.Contains(fetchResp.Result.Content[0].Text, `"runId"`) {
		t.Fatalf("expected async runId from signal_trigger_fetch, got %+v", fetchResp.Result)
	}

	// 6. Outbound response truncation budget (<= 256 KiB)
	huge := strings.Repeat("A", MaxOutboundTextBytes+10000)
	resHuge := okText(huge)
	if len(resHuge.Content[0].Text) > MaxOutboundTextBytes {
		t.Fatalf("outbound text exceeded 256 KiB budget: %d", len(resHuge.Content[0].Text))
	}
}
