package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/ui-assistant/internal/mcpclient"
)

func TestIntegrationMCPHooksWithManager(t *testing.T) {
	const headerToken = "Bearer test-mcp-hook-token"
	mcpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != headerToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch req.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Mcp-Session-Id", "hook-session-1")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"protocolVersion": mcpclient.ProtocolVersion, "capabilities": map[string]any{"tools": map[string]any{}}},
			})
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"tools": []map[string]any{
					{"name": "remote_list", "description": "list remotely"},
					{"name": "remote_delete", "description": "delete remotely"},
				}},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mcpServer.Close()

	manager := mcpclient.NewManager(mcpclient.ManagerOptions{
		AllowLoopback:  func() bool { return true },
		ToolTimeout:    func() time.Duration { return 3 * time.Second },
		ConnectTimeout: 3 * time.Second,
	})
	defer manager.Close()
	env := newTestEnv(t, envOptions{internalSecret: testInternalSecret, mcpHook: manager})
	headers := map[string]string{
		"X-LWT-Internal-Secret": testInternalSecret,
		"X-LWT-Caller-Plugin":   "agents-hub",
	}

	code, resp := postIntegration(t, env, "/api/internal/integration/mcp/sync", headers, map[string]any{
		"source":   "agents-hub",
		"revision": "sha256:rev-one",
		"servers": []map[string]any{{
			"id": "remote-http", "name": "Remote HTTP", "transport": "http",
			"url": mcpServer.URL + "/mcp", "headers": map[string]string{"Authorization": headerToken},
		}},
	})
	if code != http.StatusOK || resp["ok"] != true || resp["unchanged"] != false {
		t.Fatalf("sync status=%d body=%v", code, resp)
	}
	if got, _ := resp["toolCount"].(float64); got != 2 {
		t.Fatalf("sync toolCount=%v want 2 body=%v", resp["toolCount"], resp)
	}
	servers, _ := resp["servers"].([]any)
	if len(servers) != 1 {
		t.Fatalf("sync servers=%v", resp["servers"])
	}
	srv, _ := servers[0].(map[string]any)
	if srv["id"] != "remote-http" || srv["status"] != "ready" || srv["errorCode"] != "" {
		t.Fatalf("unexpected sync server status: %v", srv)
	}
	if got, _ := srv["toolCount"].(float64); got != 2 {
		t.Fatalf("server toolCount=%v want 2", srv["toolCount"])
	}
	encoded, _ := json.Marshal(resp)
	if strings.Contains(string(encoded), headerToken) || strings.Contains(string(encoded), "test-mcp-hook-token") {
		t.Fatal("sync response leaked MCP header secret")
	}

	code, statusResp := postIntegration(t, env, "/api/internal/integration/status", headers, map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("status=%d body=%v", code, statusResp)
	}
	mcpStatus, _ := statusResp["mcp"].(map[string]any)
	if got, _ := mcpStatus["toolCount"].(float64); got != 2 {
		t.Fatalf("status mcp toolCount=%v want 2", mcpStatus["toolCount"])
	}
	statusServers, _ := mcpStatus["servers"].([]any)
	if len(statusServers) != 1 {
		t.Fatalf("status servers=%v", mcpStatus["servers"])
	}
	statusSrv, _ := statusServers[0].(map[string]any)
	if statusSrv["status"] != "ready" || statusSrv["transport"] != "http" {
		t.Fatalf("unexpected status server: %v", statusSrv)
	}

	code, refreshResp := postIntegration(t, env, "/api/internal/integration/mcp/refresh", headers, map[string]any{"source": "agents-hub"})
	if code != http.StatusOK {
		t.Fatalf("refresh=%d body=%v", code, refreshResp)
	}
	if got, _ := refreshResp["toolCount"].(float64); got != 2 {
		t.Fatalf("refresh toolCount=%v want 2", refreshResp["toolCount"])
	}

	auditRaw, err := os.ReadFile(filepath.Join(env.dir, "audit", "audit.jsonl"))
	if err != nil {
		t.Fatalf("read audit: %v", err)
	}
	if strings.Contains(string(auditRaw), "test-mcp-hook-token") {
		t.Fatal("audit log leaked MCP header secret")
	}

	code, clearResp := postIntegration(t, env, "/api/internal/integration/mcp/clear", headers, map[string]any{"source": "agents-hub"})
	if code != http.StatusOK || clearResp["ok"] != true {
		t.Fatalf("clear=%d body=%v", code, clearResp)
	}
	if got, _ := clearResp["removed"].(float64); got != 1 {
		t.Fatalf("clear removed=%v want 1", clearResp["removed"])
	}
	code, statusResp = postIntegration(t, env, "/api/internal/integration/status", headers, map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("status after clear=%d body=%v", code, statusResp)
	}
	mcpStatus, _ = statusResp["mcp"].(map[string]any)
	if got, _ := mcpStatus["toolCount"].(float64); got != 0 {
		t.Fatalf("status toolCount after clear=%v want 0", mcpStatus["toolCount"])
	}
}
