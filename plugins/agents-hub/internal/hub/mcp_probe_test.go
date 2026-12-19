package hub

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"linuxwebtool.local/agents-hub/internal/mcp"
)

func TestMCPProbeEndpointsAndCache(t *testing.T) {
	srv, _ := newTestServer(t)

	// Mock MCP server speaking Streamable HTTP.
	okMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		_ = decodeBody(r, &req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%v,"result":{"protocolVersion":"2025-06-18","serverInfo":{"name":"ok-mcp","version":"1.0"}}}`, req.ID)
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%v,"result":{"tools":[{"name":"echo","description":"echoes"},{"name":"sum","description":"adds"}]}}`, req.ID)
		}
	}))
	defer okMCP.Close()

	badMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unauthorized Bearer secret-should-hide", http.StatusUnauthorized)
	}))
	defer badMCP.Close()

	st, err := srv.mcpStore()
	if err != nil {
		t.Fatalf("mcpStore: %v", err)
	}
	if _, err := st.SaveServer(mcp.Server{ID: "srv-ok", Name: "OK MCP", Transport: "http", URL: okMCP.URL}); err != nil {
		t.Fatalf("save srv-ok: %v", err)
	}
	if _, err := st.SaveServer(mcp.Server{
		ID: "srv-bad", Name: "Bad MCP", Transport: "http", URL: badMCP.URL,
		Headers: map[string]string{"Authorization": "Bearer secret-should-hide"},
	}); err != nil {
		t.Fatalf("save srv-bad: %v", err)
	}

	// Ensure probing still works when allowWrites is false (read-only mode).
	srv.mu.Lock()
	srv.settings.AllowWrites = false
	srv.mu.Unlock()

	code, body := do(t, srv, http.MethodGet, "/mcp/servers/missing/tools", nil)
	if code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown server tools, got %d %v", code, body)
	}

	code, body = do(t, srv, http.MethodGet, "/mcp/servers/srv-ok/tools", nil)
	if code != http.StatusOK || body["result"] != nil {
		t.Fatalf("expected nil cached result before probe, got %d %v", code, body)
	}

	code, body = do(t, srv, http.MethodPost, "/mcp/servers/srv-ok/probe", nil)
	if code != http.StatusOK {
		t.Fatalf("probe srv-ok failed: %d %v", code, body)
	}
	resMap, _ := body["result"].(map[string]any)
	if resMap["status"] != "ok" || resMap["toolCount"] != float64(2) {
		t.Fatalf("unexpected probe result: %+v", resMap)
	}

	code, body = do(t, srv, http.MethodGet, "/mcp/servers/srv-ok/tools", nil)
	if code != http.StatusOK {
		t.Fatalf("get cached tools failed: %d %v", code, body)
	}
	cached, _ := body["result"].(map[string]any)
	if cached["status"] != "ok" || cached["toolCount"] != float64(2) {
		t.Fatalf("unexpected cached result: %+v", cached)
	}

	code, body = do(t, srv, http.MethodPost, "/mcp/probe", nil)
	if code != http.StatusOK {
		t.Fatalf("probe all failed: %d %v", code, body)
	}
	if body["probed"] != float64(2) || body["succeeded"] != float64(1) || body["totalTools"] != float64(2) {
		t.Fatalf("unexpected probe all summary: %+v", body)
	}
	results, _ := body["results"].(map[string]any)
	badRes, _ := results["srv-bad"].(map[string]any)
	if badRes["status"] != "error" {
		t.Fatalf("expected srv-bad error status, got %+v", badRes)
	}
	if containsText(mustJSON(t, badRes), "secret-should-hide") {
		t.Fatalf("secret leaked in probe response: %+v", badRes)
	}

	code, mcpView := do(t, srv, http.MethodGet, "/mcp", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /mcp failed: %d %v", code, mcpView)
	}
	toolCache, _ := mcpView["toolCache"].(map[string]any)
	if len(toolCache) != 2 {
		t.Fatalf("expected 2 entries in GET /mcp toolCache, got %+v", toolCache)
	}
}
