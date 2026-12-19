package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestProbeStreamableHTTPJSONAndPagination(t *testing.T) {
	var (
		mu          sync.Mutex
		gotAuth     string
		gotSession  string
		gotProtoVer string
		gotDelete   bool
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if gotAuth == "" {
			gotAuth = r.Header.Get("Authorization")
		}
		if r.Method == http.MethodDelete {
			gotDelete = r.Header.Get("Mcp-Session-Id") == "sess-123"
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		mu.Unlock()

		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			w.Header().Set("Mcp-Session-Id", "sess-123")
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-03-26","serverInfo":{"name":"demo-http","version":"1.2.3"},"capabilities":{}}}`, string(req.ID))
		case "notifications/initialized":
			mu.Lock()
			gotSession = r.Header.Get("Mcp-Session-Id")
			gotProtoVer = r.Header.Get("MCP-Protocol-Version")
			mu.Unlock()
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			cursor, _ := req.Params["cursor"].(string)
			if cursor == "" {
				fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"zeta","description":"last tool","inputSchema":{"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}}],"nextCursor":"page-2"}}`, string(req.ID))
			} else {
				fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"alpha","title":"Alpha Tool","description":"first tool"}]}}`, string(req.ID))
			}
		default:
			http.Error(w, "unknown method", http.StatusBadRequest)
		}
	}))
	defer srv.Close()

	res := ProbeServer(context.Background(), Server{
		ID:        "http-demo",
		Transport: transportHTTP,
		URL:       srv.URL,
		Headers:   map[string]string{"Authorization": "Bearer secret-tok"},
	}, 5*time.Second)

	if res.Status != "ok" {
		t.Fatalf("expected ok, got %+v", res)
	}
	if res.ToolCount != 2 || len(res.Tools) != 2 {
		t.Fatalf("expected 2 tools, got %+v", res)
	}
	if res.Tools[0].Name != "alpha" || res.Tools[0].Title != "Alpha Tool" || res.Tools[1].Name != "zeta" {
		t.Fatalf("tools not sorted/parsed properly: %+v", res.Tools)
	}
	if res.ProtocolVersion != "2025-03-26" || res.ServerName != "demo-http" || res.ServerVersion != "1.2.3" {
		t.Fatalf("unexpected server metadata: %+v", res)
	}
	mu.Lock()
	defer mu.Unlock()
	if gotAuth != "Bearer secret-tok" {
		t.Fatalf("missing Authorization header: %q", gotAuth)
	}
	if gotSession != "sess-123" || gotProtoVer != "2025-03-26" {
		t.Fatalf("missing session/protocol headers: session=%q proto=%q", gotSession, gotProtoVer)
	}
	if !gotDelete {
		t.Fatalf("expected DELETE session cleanup")
	}
}

func TestProbeStreamableHTTPSSEBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		switch req.Method {
		case "initialize":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"protocolVersion\":\"2025-06-18\",\"serverInfo\":{\"name\":\"sse-body\"}}}\n\n", string(req.ID))
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, ": keepalive\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"tools\":[{\"name\":\"ping\",\"description\":\"pong\"}]}}\n\n", string(req.ID))
		}
	}))
	defer srv.Close()

	res := ProbeServer(context.Background(), Server{
		ID:        "http-sse-body",
		Transport: transportHTTP,
		URL:       srv.URL,
	}, 5*time.Second)

	if res.Status != "ok" || res.ToolCount != 1 || res.Tools[0].Name != "ping" {
		t.Fatalf("unexpected result: %+v", res)
	}
}

func newLegacySSEServer(t *testing.T, rejectPOST bool) *httptest.Server {
	t.Helper()
	var (
		mu       sync.Mutex
		sessions = map[string]chan string{}
	)
	mux := http.NewServeMux()
	mux.HandleFunc("/mcp/sse", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			if rejectPOST {
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			http.Error(w, "unexpected post", http.StatusBadRequest)
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flush", http.StatusInternalServerError)
			return
		}
		sid := "s1"
		ch := make(chan string, 16)
		mu.Lock()
		sessions[sid] = ch
		mu.Unlock()
		defer func() {
			mu.Lock()
			delete(sessions, sid)
			mu.Unlock()
		}()

		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fmt.Fprintf(w, "event: endpoint\ndata: /mcp/messages?session=%s\n\n", sid)
		flusher.Flush()

		for {
			select {
			case msg := <-ch:
				fmt.Fprintf(w, "event: message\ndata: %s\n\n", msg)
				flusher.Flush()
			case <-r.Context().Done():
				return
			}
		}
	})
	mux.HandleFunc("/mcp/messages", func(w http.ResponseWriter, r *http.Request) {
		sid := r.URL.Query().Get("session")
		mu.Lock()
		ch := sessions[sid]
		mu.Unlock()
		if ch == nil {
			http.Error(w, "missing session", http.StatusNotFound)
			return
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		switch req.Method {
		case "initialize":
			ch <- fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","serverInfo":{"name":"legacy-sse","version":"0.9"}}}`, string(req.ID))
		case "notifications/initialized":
		case "tools/list":
			ch <- fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"search","description":"search web"},{"name":"fetch","description":"fetch page"}]}}`, string(req.ID))
		}
		w.WriteHeader(http.StatusAccepted)
	})
	return httptest.NewServer(mux)
}

func TestProbeLegacySSE(t *testing.T) {
	srv := newLegacySSEServer(t, true)
	defer srv.Close()

	res := ProbeServer(context.Background(), Server{
		ID:        "sse-demo",
		Transport: transportSSE,
		URL:       srv.URL + "/mcp/sse",
	}, 5*time.Second)

	if res.Status != "ok" || res.ToolCount != 2 || res.ServerName != "legacy-sse" {
		t.Fatalf("unexpected legacy SSE result: %+v", res)
	}
	if res.Tools[0].Name != "fetch" || res.Tools[1].Name != "search" {
		t.Fatalf("unexpected tools: %+v", res.Tools)
	}
}

func TestProbeHTTPFallsBackToLegacySSE(t *testing.T) {
	srv := newLegacySSEServer(t, true)
	defer srv.Close()

	res := ProbeServer(context.Background(), Server{
		ID:        "infiniweb-like",
		Transport: transportHTTP,
		URL:       srv.URL + "/mcp/sse",
	}, 5*time.Second)

	if res.Status != "ok" || res.ToolCount != 2 || res.ServerName != "legacy-sse" {
		t.Fatalf("expected HTTP->SSE fallback to succeed, got %+v", res)
	}
}

func TestProbeStdioRoundTrip(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	res := ProbeServer(context.Background(), Server{
		ID:        "stdio-helper",
		Transport: transportStdio,
		Command:   exe,
		Args:      []string{"-test.run=TestHelperStdioMCPServer"},
		Env:       map[string]string{"LWT_MCP_HELPER_MODE": "1", "TEST_TOOL_PREFIX": "demo"},
	}, 10*time.Second)

	if res.Status != "ok" {
		t.Fatalf("expected stdio probe ok, got %+v", res)
	}
	if res.ToolCount != 1 || res.Tools[0].Name != "demo_echo" || res.ServerName != "helper-stdio" {
		t.Fatalf("unexpected stdio probe result: %+v", res)
	}
}

func TestHelperStdioMCPServer(t *testing.T) {
	if os.Getenv("LWT_MCP_HELPER_MODE") != "1" {
		t.Skip("helper subprocess only")
	}
	prefix := os.Getenv("TEST_TOOL_PREFIX")
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			fmt.Fprintf(os.Stdout, "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"protocolVersion\":\"2025-06-18\",\"serverInfo\":{\"name\":\"helper-stdio\",\"version\":\"2.0\"}}}\n", string(req.ID))
		case "notifications/initialized":
		case "tools/list":
			fmt.Fprintf(os.Stdout, "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"tools\":[{\"name\":\"%s_echo\",\"description\":\"echo input\"}]}}\n", string(req.ID), prefix)
		}
	}
	os.Exit(0)
}

func TestProbeRedactsSecretsInErrors(t *testing.T) {
	secret := "super-secret-value-123456"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "bad token Bearer "+secret+" sk-abcdefghijklmnop", http.StatusUnauthorized)
	}))
	defer srv.Close()

	res := ProbeServer(context.Background(), Server{
		ID:        "secret-err",
		Transport: transportHTTP,
		URL:       srv.URL,
		Headers:   map[string]string{"Authorization": "Bearer " + secret},
	}, 5*time.Second)

	if res.Status != "error" {
		t.Fatalf("expected error status, got %+v", res)
	}
	if strings.Contains(res.Error, secret) || strings.Contains(res.Error, "sk-abcdefghijklmnop") {
		t.Fatalf("secret leaked in probe error: %q", res.Error)
	}
	if !strings.Contains(res.Error, "***") {
		t.Fatalf("expected redacted placeholder in error: %q", res.Error)
	}
}

func TestToolCacheSaveInvalidateOnConfigChangeAndDelete(t *testing.T) {
	st := newTestStore(t)
	srv, err := st.SaveServer(Server{
		ID: "cached-srv", Name: "Old Name", Transport: transportHTTP, URL: "https://a.example/mcp",
	})
	if err != nil {
		t.Fatalf("SaveServer: %v", err)
	}
	if err := st.SaveServerProbe(ProbeResult{
		ServerID:   srv.ID,
		Transport:  transportHTTP,
		Status:     "ok",
		ToolCount:  1,
		Tools:      []Tool{{Name: "t1"}},
		ConfigHash: ServerConfigHash(srv),
	}); err != nil {
		t.Fatalf("SaveServerProbe: %v", err)
	}

	// Editing only Name keeps cached tools intact.
	if _, err := st.SaveServer(Server{
		ID: "cached-srv", Name: "New Name", Transport: transportHTTP, URL: "https://a.example/mcp",
	}); err != nil {
		t.Fatalf("SaveServer rename: %v", err)
	}
	cache, err := st.LoadToolCache()
	if err != nil || cache["cached-srv"].ToolCount != 1 {
		t.Fatalf("rename should preserve cache, got err=%v cache=%+v", err, cache)
	}

	// Changing URL invalidates cached tools.
	if _, err := st.SaveServer(Server{
		ID: "cached-srv", Name: "New Name", Transport: transportHTTP, URL: "https://b.example/mcp",
	}); err != nil {
		t.Fatalf("SaveServer url change: %v", err)
	}
	cache, err = st.LoadToolCache()
	if err != nil {
		t.Fatalf("LoadToolCache: %v", err)
	}
	if _, ok := cache["cached-srv"]; ok {
		t.Fatalf("url change should invalidate cache, got %+v", cache)
	}

	// Re-cache and verify DeleteServer clears cache.
	_ = st.SaveServerProbe(ProbeResult{ServerID: "cached-srv", Status: "ok", ToolCount: 1, Tools: []Tool{{Name: "t2"}}})
	if _, err := st.DeleteServer("cached-srv"); err != nil {
		t.Fatalf("DeleteServer: %v", err)
	}
	cache, _ = st.LoadToolCache()
	if _, ok := cache["cached-srv"]; ok {
		t.Fatalf("DeleteServer should clear cache, got %+v", cache)
	}
}
