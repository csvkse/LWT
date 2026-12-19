package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/provider"
)

func waitTurnEnd(t *testing.T, sse *sseClient, timeout time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		ev, ok := sse.next(time.Until(deadline))
		if !ok {
			break
		}
		if ev.Type == "turn_end" {
			return ev.Data
		}
	}
	t.Fatalf("timeout waiting for turn_end")
	return nil
}

func putConfig(t *testing.T, env *testEnv, body map[string]any) map[string]any {
	t.Helper()
	resp, data := env.do(http.MethodPut, "/api/config", body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/config status=%d body=%s", resp.StatusCode, data)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("decode config: %v", err)
	}
	return out
}

func TestConfigFullUpdateAndModelsEndpoint(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+testAPIKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"claude-sonnet","context_length":200000},{"id":"default-chat"}]}`))
	}))
	defer upstream.Close()

	env := newTestEnv(t, envOptions{setKey: true})
	updated := putConfig(t, env, map[string]any{
		"baseUrl":                 upstream.URL + "/v1",
		"model":                   "default-chat",
		"temperature":             0.4,
		"topP":                    0.9,
		"maxOutputTokens":         2048,
		"reasoningEffort":         "medium",
		"customSystemPrompt":      "Prefer concise answers",
		"allowR3":                 true,
		"allowAutoApprove":        false,
		"allowLoopbackUpstream":   true,
		"disabledToolGroups":      []string{"mcp"},
		"maxSteps":                8,
		"requestTimeoutSec":       45,
		"toolTimeoutSec":          25,
		"approvalTimeoutSec":      90,
		"maxRetries":              2,
		"toolResultMaxBytes":      16384,
		"contextWindow":           128000,
		"autoCompactEnabled":      true,
		"autoCompactThresholdPct": 70,
		"compactKeepRecentTurns":  2,
		"compactStrategy":         "trim",
		"sessionIdleTtlMin":       30,
		"defaultMode":             policy.ModeReadWrite,
	})
	if updated["topP"].(float64) != 0.9 || updated["compactStrategy"] != "trim" || updated["contextWindow"].(float64) != 128000 {
		t.Fatalf("unexpected updated config: %v", updated)
	}
	if _, leaked := updated["apiKey"]; leaked {
		t.Fatalf("config view leaked apiKey: %v", updated)
	}
	// Invalid config is rejected with INVALID_CONFIG.
	resp, data := env.do(http.MethodPut, "/api/config", map[string]any{"contextWindow": 100})
	if resp.StatusCode != http.StatusBadRequest || errCodeOf(t, data) != policy.CodeInvalidConfig {
		t.Fatalf("invalid config: %d %s", resp.StatusCode, data)
	}

	resp, data = env.do(http.MethodGet, "/api/models?refresh=1", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/models status=%d body=%s", resp.StatusCode, data)
	}
	var models struct {
		Models []struct {
			ID            string `json:"id"`
			ContextWindow int    `json:"contextWindow"`
		} `json:"models"`
		Source  string `json:"source"`
		Cached  bool   `json:"cached"`
		Fetched string `json:"fetchedAt"`
	}
	if err := json.Unmarshal(data, &models); err != nil {
		t.Fatalf("decode models: %v", err)
	}
	if len(models.Models) != 2 || models.Models[0].ID != "claude-sonnet" || models.Models[0].ContextWindow != 200000 || models.Models[1].ID != "default-chat" {
		t.Fatalf("unexpected models: %s", data)
	}
	if models.Source != "gateway" || models.Cached {
		t.Fatalf("unexpected models meta: %+v", models)
	}
	resp, data = env.do(http.MethodGet, "/api/models", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(data), `"cached":true`) {
		t.Fatalf("expected cached models: %d %s", resp.StatusCode, data)
	}

	noKey := newTestEnv(t, envOptions{})
	resp, data = noKey.do(http.MethodGet, "/api/models", nil)
	if resp.StatusCode != http.StatusBadRequest || errCodeOf(t, data) != policy.CodeMissingModelKey {
		t.Fatalf("missing key models: %d %s", resp.StatusCode, data)
	}
}

func TestManualCompactRewindForkRenameExportResumePurge(t *testing.T) {
	prov := &mockProvider{script: func(req provider.ChatRequest, call int) (provider.ChatResponse, []string, error) {
		resp := provider.ChatResponse{Content: "reply", FinishReason: "stop", Usage: provider.Usage{PromptTokens: 12, CompletionTokens: 4, TotalTokens: 16}}
		return resp, []string{"reply"}, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true})
	putConfig(t, env, map[string]any{"compactKeepRecentTurns": 1, "compactStrategy": "trim"})

	id := env.createSession("tab-1", policy.ModeReadOnly, "compact-target")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)

	send := func(text string) {
		resp, data := env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": text})
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("message %q: %d %s", text, resp.StatusCode, data)
		}
		waitTurnEnd(t, sse, 3*time.Second)
	}
	send("alpha question")
	send("beta question")

	resp, data := env.do(http.MethodPost, "/api/sessions/"+id+"/compact", map[string]any{
		"clientId": "tab-1", "strategy": "trim", "instructions": "focus on results",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("compact status=%d body=%s", resp.StatusCode, data)
	}
	var compactRes struct {
		Compacted     bool   `json:"compacted"`
		Strategy      string `json:"strategy"`
		TokensBefore  int    `json:"tokensBefore"`
		TokensAfter   int    `json:"tokensAfter"`
		SummaryID     string `json:"summaryId"`
		ContextWindow int    `json:"contextWindow"`
	}
	if err := json.Unmarshal(data, &compactRes); err != nil {
		t.Fatalf("decode compact: %v", err)
	}
	if !compactRes.Compacted || compactRes.SummaryID == "" || compactRes.Strategy != "trim" || compactRes.TokensBefore == 0 {
		t.Fatalf("unexpected compact result: %s", data)
	}
	sawCompacted := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !sawCompacted {
		ev, ok := sse.next(time.Until(deadline))
		if !ok {
			break
		}
		if ev.Type == "context_compacted" && strOf(ev.Data, "summaryId") == compactRes.SummaryID {
			sawCompacted = true
		}
	}
	if !sawCompacted {
		t.Fatalf("missing context_compacted SSE event")
	}
	// Nothing to compact now is idempotent.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/compact", map[string]any{"clientId": "tab-1", "strategy": "trim"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(data), `"compacted":false`) {
		t.Fatalf("second compact: %d %s", resp.StatusCode, data)
	}
	// Context endpoint reflects the summary id.
	resp, data = env.do(http.MethodGet, "/api/sessions/"+id+"/context?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(data), compactRes.SummaryID) {
		t.Fatalf("context endpoint: %d %s", resp.StatusCode, data)
	}

	// Add one more turn after compact so rewind removes 1 turn.
	send("gamma question")
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/rewind", map[string]any{"clientId": "tab-1", "keepUserTurns": 1})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rewind: %d %s", resp.StatusCode, data)
	}
	var rewindRes struct {
		Rewound      bool `json:"rewound"`
		TurnsKept    int  `json:"turnsKept"`
		TurnsRemoved int  `json:"turnsRemoved"`
		Messages     int  `json:"messages"`
	}
	if err := json.Unmarshal(data, &rewindRes); err != nil {
		t.Fatalf("decode rewind: %v", err)
	}
	if !rewindRes.Rewound || rewindRes.TurnsKept != 1 || rewindRes.TurnsRemoved != 1 || rewindRes.Messages < 1 {
		t.Fatalf("unexpected rewind: %s", data)
	}
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/rewind", map[string]any{"clientId": "tab-1", "keepUserTurns": 99})
	if resp.StatusCode != http.StatusBadRequest || errCodeOf(t, data) != policy.CodeInvalidRequest {
		t.Fatalf("invalid rewind: %d %s", resp.StatusCode, data)
	}

	// Rename and search.
	resp, data = env.do(http.MethodPatch, "/api/sessions/"+id, map[string]any{"clientId": "tab-1", "title": "Renamed Session"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(data), "Renamed Session") {
		t.Fatalf("rename: %d %s", resp.StatusCode, data)
	}
	resp, data = env.do(http.MethodGet, "/api/sessions?q=Renamed&limit=10", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(data), id) {
		t.Fatalf("search: %d %s", resp.StatusCode, data)
	}

	// Export markdown and JSON.
	upstreamResp, mdData := env.do(http.MethodGet, "/api/sessions/"+id+"/export?format=md&clientId=tab-1", nil)
	if upstreamResp.StatusCode != http.StatusOK || !strings.Contains(string(mdData), "# Renamed Session") || !strings.Contains(string(mdData), "alpha question") {
		t.Fatalf("export md: %d %s", upstreamResp.StatusCode, mdData)
	}
	upstreamResp, jsonData := env.do(http.MethodGet, "/api/sessions/"+id+"/export?format=json&clientId=tab-1", nil)
	if upstreamResp.StatusCode != http.StatusOK {
		t.Fatalf("export json: %d %s", upstreamResp.StatusCode, jsonData)
	}
	var exported map[string]any
	if err := json.Unmarshal(jsonData, &exported); err != nil || exported["sessionId"] != id {
		t.Fatalf("decode export json: %v %s", err, jsonData)
	}

	// Fork copies context into a new session.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/fork", map[string]any{"clientId": "tab-1", "title": "Forked Session"})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("fork: %d %s", resp.StatusCode, data)
	}
	var forkSnap struct {
		SessionID          string `json:"sessionId"`
		Title              string `json:"title"`
		ControllerClientID string `json:"controllerClientId"`
	}
	if err := json.Unmarshal(data, &forkSnap); err != nil {
		t.Fatalf("decode fork: %v", err)
	}
	if forkSnap.SessionID == "" || forkSnap.SessionID == id || forkSnap.Title != "Forked Session" || forkSnap.ControllerClientID != "tab-1" {
		t.Fatalf("unexpected fork snapshot: %s", data)
	}
	if ts, ok := env.engine.Transcript().Get(forkSnap.SessionID); !ok || len(ts.Messages) == 0 {
		t.Fatalf("fork transcript missing: %+v", ts)
	}

	// Delete without purge keeps history/transcript; resume rebuilds live session.
	resp, _ = env.do(http.MethodDelete, "/api/sessions/"+id+"?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete live: %d", resp.StatusCode)
	}
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/resume", map[string]any{"clientId": "tab-2"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(data), "tab-2") {
		t.Fatalf("resume: %d %s", resp.StatusCode, data)
	}
	// Resume by same lease is idempotent; other client is locked unless takeover.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/resume", map[string]any{"clientId": "tab-3"})
	if resp.StatusCode != http.StatusConflict || errCodeOf(t, data) != policy.CodeSessionLocked {
		t.Fatalf("resume locked: %d %s", resp.StatusCode, data)
	}
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/resume", map[string]any{"clientId": "tab-3", "takeover": true})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(data), "tab-3") {
		t.Fatalf("resume takeover: %d %s", resp.StatusCode, data)
	}

	// Purge removes live session, history and transcript.
	resp, data = env.do(http.MethodDelete, "/api/sessions/"+id+"?purge=1&clientId=tab-3", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("purge: %d %s", resp.StatusCode, data)
	}
	if _, ok := env.engine.Transcript().Get(id); ok {
		t.Fatalf("transcript survived purge")
	}
	resp, data = env.do(http.MethodGet, "/api/sessions/"+id+"/history", nil)
	if resp.StatusCode != http.StatusNotFound || errCodeOf(t, data) != policy.CodeSessionNotFound {
		t.Fatalf("history after purge: %d %s", resp.StatusCode, data)
	}
}

func TestMCPDiscoverRegistersDynamicTools(t *testing.T) {
	prov := &mockProvider{script: func(_ provider.ChatRequest, _ int) (provider.ChatResponse, []string, error) {
		return finalReply("ok"), nil, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true})
	id := env.createSession("tab-1", policy.ModeReadOnly, "mcp")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)

	resp, data := env.do(http.MethodPost, "/api/mcp/discover", map[string]any{
		"sessionId": id,
		"clientId":  "tab-1",
		"tools": []map[string]any{
			{"name": "items_list", "title": "List items", "description": "List available items"},
			{"name": "credential_dump", "description": "must be dropped"},
			{"name": "bad name!", "description": "invalid"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("discover: %d %s", resp.StatusCode, data)
	}
	var disc struct {
		Accepted int `json:"accepted"`
		Skipped  int `json:"skipped"`
		Tools    []struct {
			Name     string `json:"name"`
			WireName string `json:"wireName"`
			Risk     string `json:"risk"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(data, &disc); err != nil {
		t.Fatalf("decode discover: %v", err)
	}
	if disc.Accepted != 1 || disc.Skipped != 2 || len(disc.Tools) != 1 {
		t.Fatalf("unexpected discover result: %s", data)
	}
	if disc.Tools[0].WireName != "mcp__items_list" || disc.Tools[0].Risk != string(policy.RiskR0) {
		t.Fatalf("unexpected dynamic tool: %+v", disc.Tools[0])
	}

	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "hello"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("message: %d %s", resp.StatusCode, data)
	}
	waitTurnEnd(t, sse, 3*time.Second)
	reqs := prov.Requests()
	if len(reqs) == 0 {
		t.Fatalf("provider received no request")
	}
	found := false
	for _, tool := range reqs[0].Tools {
		fn, _ := tool["function"].(map[string]any)
		if fn["name"] == "mcp__items_list" {
			found = true
		}
	}
	if !found {
		t.Fatalf("dynamic tool missing from model tool definitions: %+v", reqs[0].Tools)
	}
}

func TestIdleSessionReaperRemovesExpiredSessions(t *testing.T) {
	env := newTestEnv(t, envOptions{})
	id := env.createSession("tab-1", policy.ModeReadOnly, "ttl")
	sess, ok := env.sessions.Get(id)
	if !ok {
		t.Fatalf("session missing")
	}
	sess.SetExpiry(time.Now().Add(-time.Minute))
	removed := env.engine.ReapExpiredSessions(time.Now())
	if len(removed) == 0 {
		t.Fatalf("expected expired session removed")
	}
	if _, still := env.sessions.Get(id); still {
		t.Fatalf("expired session still present")
	}
}

func TestContextUsageUsesLatestPromptTokensNotCumulative(t *testing.T) {
	prov := &mockProvider{script: func(req provider.ChatRequest, call int) (provider.ChatResponse, []string, error) {
		return provider.ChatResponse{
			Content:      "ok",
			FinishReason: "stop",
			Usage:        provider.Usage{PromptTokens: 60000, CompletionTokens: 100, TotalTokens: 60100},
		}, []string{"ok"}, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true})
	putConfig(t, env, map[string]any{"contextWindow": 128000, "autoCompactEnabled": false, "compactKeepRecentTurns": 1, "compactStrategy": "trim"})

	id := env.createSession("tab-1", policy.ModeReadOnly, "usage-check")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)

	for i := 0; i < 3; i++ {
		resp, data := env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "turn"})
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("turn %d: %d %s", i, resp.StatusCode, data)
		}
		waitTurnEnd(t, sse, 3*time.Second)
	}

	// Cumulative spend is 180000, but latest single-request prompt is 60000.
	ts, ok := env.engine.Transcript().Get(id)
	if !ok || ts.Usage == nil {
		t.Fatalf("missing transcript usage")
	}
	if ts.Usage.PromptTokens != 180000 {
		t.Fatalf("expected cumulative promptTokens=180000, got %d", ts.Usage.PromptTokens)
	}
	if ts.Usage.LastPromptTokens != 60000 {
		t.Fatalf("expected lastPromptTokens=60000, got %d", ts.Usage.LastPromptTokens)
	}

	// Delete live session so context falls back to PERSISTED transcript.
	resp, _ := env.do(http.MethodDelete, "/api/sessions/"+id+"?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete live: %d", resp.StatusCode)
	}
	resp, data := env.do(http.MethodGet, "/api/sessions/"+id+"/context?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("persisted context: %d %s", resp.StatusCode, data)
	}
	var ctxView struct {
		EstimatedTokens int `json:"estimatedTokens"`
		PromptTokens    int `json:"promptTokens"`
	}
	if err := json.Unmarshal(data, &ctxView); err != nil {
		t.Fatalf("decode context: %v", err)
	}
	if ctxView.PromptTokens != 60000 || ctxView.EstimatedTokens != 60000 {
		t.Fatalf("persisted context should use lastPromptTokens=60000, got %+v", ctxView)
	}

	// Resume session: live context must stay around 60000, never 180000.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/resume", map[string]any{"clientId": "tab-2"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("resume: %d %s", resp.StatusCode, data)
	}
	resp, data = env.do(http.MethodGet, "/api/sessions/"+id+"/context?clientId=tab-2", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("resumed context: %d %s", resp.StatusCode, data)
	}
	if err := json.Unmarshal(data, &ctxView); err != nil {
		t.Fatalf("decode resumed context: %v", err)
	}
	if ctxView.PromptTokens != 60000 || ctxView.EstimatedTokens >= 128000 {
		t.Fatalf("resumed context inflated by cumulative spend: %+v", ctxView)
	}

	// Compact clears persisted LastPromptTokens while preserving cumulative PromptTokens.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/compact", map[string]any{"clientId": "tab-2", "strategy": "trim"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("compact: %d %s", resp.StatusCode, data)
	}
	ts, _ = env.engine.Transcript().Get(id)
	if ts.Usage.LastPromptTokens != 0 || ts.Usage.PromptTokens != 180000 {
		t.Fatalf("after compact expected LastPromptTokens=0 and cumulative=180000, got %+v", ts.Usage)
	}

	// Legacy transcript without LastPromptTokens (cumulative 147000 only) must not inflate context.
	legacy := *ts.Usage
	legacy.PromptTokens = 147000
	legacy.LastPromptTokens = 0
	legacy.LastCompletionTokens = 0
	if err := env.engine.Transcript().RecordUsage(id, legacy); err != nil {
		t.Fatalf("record legacy usage: %v", err)
	}
	resp, _ = env.do(http.MethodDelete, "/api/sessions/"+id+"?clientId=tab-2", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete live 2: %d", resp.StatusCode)
	}
	resp, data = env.do(http.MethodGet, "/api/sessions/"+id+"/context?clientId=tab-2", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("legacy persisted context: %d %s", resp.StatusCode, data)
	}
	if err := json.Unmarshal(data, &ctxView); err != nil {
		t.Fatalf("decode legacy context: %v", err)
	}
	if ctxView.PromptTokens != 0 || ctxView.EstimatedTokens >= 128000 {
		t.Fatalf("legacy cumulative promptTokens leaked into context: %+v", ctxView)
	}
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/resume", map[string]any{"clientId": "tab-3"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("resume legacy: %d %s", resp.StatusCode, data)
	}
	resp, data = env.do(http.MethodGet, "/api/sessions/"+id+"/context?clientId=tab-3", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("resumed legacy context: %d %s", resp.StatusCode, data)
	}
	if err := json.Unmarshal(data, &ctxView); err != nil {
		t.Fatalf("decode resumed legacy context: %v", err)
	}
	if ctxView.PromptTokens != 0 || ctxView.EstimatedTokens >= 128000 {
		t.Fatalf("resumed legacy cumulative promptTokens leaked into context: %+v", ctxView)
	}
}
