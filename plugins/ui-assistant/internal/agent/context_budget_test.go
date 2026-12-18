package agent

import (
	"encoding/json"
	"strings"
	"testing"

	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/provider"
	"linuxwebtool.local/ui-assistant/internal/store"
)

func testConfig() store.Config {
	cfg := store.DefaultConfig()
	cfg.ToolResultMaxBytes = 8192
	cfg.CompactKeepRecentTurns = 1
	return cfg
}

func TestToolResultLimitTiers(t *testing.T) {
	cases := []struct {
		tool string
		max  int
		want int
	}{
		{"ui.snapshot", 8192, 8192},
		{"ui.snapshot", 32768, 8192},
		{"mcp.list_tools", 8192, 4096},
		{"ui.get_route", 8192, 1024},
		{"ui.click", 8192, 1024},
		{"api.create", 8192, 1024},
		{"api.get", 8192, 8192},
		{"mcp.call_tool", 8192, 8192},
		{"ui.snapshot", 0, 8192},
	}
	for _, tc := range cases {
		if got := toolResultLimit(tc.tool, tc.max); got != tc.want {
			t.Errorf("toolResultLimit(%q,%d)=%d want %d", tc.tool, tc.max, got, tc.want)
		}
	}
	if got := toolResultLimit("api.get", 0); got != MaxToolResultBytes {
		t.Errorf("default max=%d want %d", got, MaxToolResultBytes)
	}
}

func TestSanitizeToolDataOversizedReturnsSummaryAndHandle(t *testing.T) {
	e := NewEngine(Options{})
	items := make([]any, 200)
	for i := range items {
		items[i] = map[string]any{"id": i, "name": "item-with-a-long-name-" + strings.Repeat("y", 120)}
	}
	raw, _ := json.Marshal(map[string]any{"items": items, "total": len(items)})
	data, truncated, ref := e.sanitizeToolData(raw, "api.get", 4096)
	if !truncated || ref == "" {
		t.Fatalf("expected truncation with handle, got truncated=%v ref=%q", truncated, ref)
	}
	var payload map[string]any
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatalf("payload not JSON: %v", err)
	}
	if payload["summary"] == nil || payload["preview"] == nil || payload["resultRef"] != ref {
		t.Fatalf("missing summary/preview/resultRef: %s", data)
	}
	if !strings.Contains(payload["summary"].(string), "JSON object with 2 keys: items, total") {
		t.Fatalf("unexpected summary: %v", payload["summary"])
	}
	if len(data) >= len(raw)/2 {
		t.Fatalf("reduced payload too large: %d vs original %d", len(data), len(raw))
	}
	// Baseline: old generic path with default 16384 budget produced a raw string preview.
	oldPreview, _ := policy.TruncateString(string(policy.RedactJSON(raw)), 16384-512)
	oldPayload, _ := json.Marshal(map[string]any{
		"truncated": true, "originalBytes": len(raw), "preview": oldPreview,
		"hint": "narrow the request (selector/keyword/offset/limit) to read the full result",
	})
	t.Logf("oversized result bytes: old=%d new=%d original=%d", len(oldPayload), len(data), len(raw))
	full, ok := e.ToolResultByRef(ref)
	if !ok || len(full) != len(raw) {
		t.Fatalf("handle lookup failed: ok=%v len=%d", ok, len(full))
	}
	if _, ok := e.ToolResultByRef("res_missing"); ok {
		t.Fatal("unknown handle should not resolve")
	}
}

func TestSanitizeToolDataSmallStaysIntact(t *testing.T) {
	e := NewEngine(Options{})
	raw := json.RawMessage(`{"route":"#/plugins","nodes":[]}`)
	data, truncated, ref := e.sanitizeToolData(raw, "ui.snapshot", 8192)
	if truncated || ref != "" || !strings.Contains(string(data), `"route":"#/plugins"`) {
		t.Fatalf("small result changed: truncated=%v ref=%q data=%s", truncated, ref, data)
	}
}

func TestBuildRequestMicroCompactsOldToolResultsOnly(t *testing.T) {
	e := NewEngine(Options{})
	cfg := testConfig()
	sess, err := e.opts.Sessions.Create("tab-1", policy.ModeReadOnly, "demo", "tester")
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	big := `{"untrusted":true,"ok":true,"data":{"rows":["` + strings.Repeat("z", 2000) + `"]}}`
	run := &runState{calibrationRatio: 1, pending: map[string]*pendingTool{}, history: []provider.Message{
		{Role: "user", Content: "first question"},
		{Role: "assistant", ToolCalls: []provider.ToolCall{{ID: "c1", Type: "function", Function: provider.FunctionCall{Name: "api.get", Arguments: "{}"}}}},
		{Role: "tool", ToolCallID: "c1", Name: "api.get", Content: big},
		{Role: "user", Content: "follow-up"},
	}}
	req := e.buildRequest(cfg, sess, run)
	var toolMsg string
	for _, m := range req.Messages {
		if m.Role == "tool" && m.ToolCallID == "c1" {
			toolMsg = m.Content
		}
	}
	if !strings.Contains(toolMsg, `"compacted":true`) {
		t.Fatalf("old tool result not micro-compacted in outgoing request: %s", toolMsg)
	}
	if len(toolMsg) >= len(big)/2 {
		t.Fatalf("micro-compacted content not smaller: %d vs %d", len(toolMsg), len(big))
	}
	stored := e.snapshotHistory(run)
	if stored[2].Content != big {
		t.Fatal("stored history must keep the full tool result")
	}
	// Recent tool result stays intact.
	run.history = append(run.history, provider.Message{Role: "assistant", ToolCalls: []provider.ToolCall{{ID: "c2", Type: "function", Function: provider.FunctionCall{Name: "api.get", Arguments: "{}"}}}}, provider.Message{Role: "tool", ToolCallID: "c2", Name: "api.get", Content: big})
	req = e.buildRequest(cfg, sess, run)
	for _, m := range req.Messages {
		if m.Role == "tool" && m.ToolCallID == "c2" && m.Content != big {
			t.Fatalf("recent tool result should stay intact")
		}
	}
}
