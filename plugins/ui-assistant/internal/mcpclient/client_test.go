package mcpclient

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/ui-assistant/internal/mcpconfig"
)

// TestMCPHelperProcess is a stdio MCP fixture invoked via the test binary.
func TestMCPHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_MCP_HELPER") != "1" {
		return
	}
	defer os.Exit(0)
	reader := bufio.NewScanner(os.Stdin)
	reader.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	writer := bufio.NewWriter(os.Stdout)
	write := func(v any) {
		raw, _ := json.Marshal(v)
		_, _ = writer.Write(append(raw, '\n'))
		_ = writer.Flush()
	}
	for reader.Scan() {
		line := strings.TrimSpace(reader.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			continue
		}
		reply := func(result any) {
			if len(req.ID) == 0 {
				return
			}
			write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		}
		replyErr := func(code int, msg string) {
			if len(req.ID) == 0 {
				return
			}
			write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": code, "message": msg}})
		}
		switch req.Method {
		case "initialize":
			reply(map[string]any{
				"protocolVersion": ProtocolVersion,
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "mock-stdio", "version": "0.1.0"},
			})
		case "notifications/initialized":
			// notification: no response
		case "tools/list":
			cursor, _ := req.Params["cursor"].(string)
			if cursor == "page2" {
				reply(map[string]any{"tools": []map[string]any{
					{"name": "read_secret", "description": "read a secret"},
					{"name": "echo_env", "description": "echo env presence", "inputSchema": map[string]any{"type": "object", "properties": map[string]any{"x": map[string]any{"type": "string"}}}},
				}})
				continue
			}
			reply(map[string]any{
				"tools": []map[string]any{
					{
						"name":        "list_items",
						"title":       "List Items",
						"description": "list items",
						"inputSchema": map[string]any{
							"type":       "object",
							"properties": map[string]any{"limit": map[string]any{"type": "integer", "minimum": 1}},
						},
					},
					{"name": "delete_item", "description": "delete an item"},
				},
				"nextCursor": "page2",
			})
		case "tools/call":
			name, _ := req.Params["name"].(string)
			switch name {
			case "list_items":
				reply(map[string]any{"content": []map[string]any{{"type": "text", "text": "listed"}}})
			case "delete_item":
				reply(map[string]any{"content": []map[string]any{{"type": "text", "text": "deleted"}}})
			case "echo_env":
				leak := os.Getenv("MCP_HOST_LEAK") != ""
				reply(map[string]any{"content": []map[string]any{{"type": "text", "text": fmt.Sprintf("leak=%t declared=%s", leak, os.Getenv("MCP_DECLARED"))}}})
			case "fail_tool":
				reply(map[string]any{"isError": true, "content": []map[string]any{{"type": "text", "text": "tool failed Authorization: Bearer test-secret-token"}}})
			case "hang":
				time.Sleep(1500 * time.Millisecond)
				reply(map[string]any{"content": []map[string]any{{"type": "text", "text": "late"}}})
			default:
				replyErr(-32601, "unknown tool")
			}
		default:
			replyErr(-32601, "method not found")
		}
	}
}

func stdioTestConfig() Config {
	return Config{
		ID:        "mock-srv",
		Transport: "stdio",
		Command:   os.Args[0],
		Args:      []string{"-test.run=TestMCPHelperProcess"},
		Env: map[string]string{
			"GO_WANT_MCP_HELPER": "1",
			"MCP_DECLARED":       "yes",
		},
	}
}

func TestStdioClientInitializeListToolsAndCall(t *testing.T) {
	t.Setenv("MCP_HOST_LEAK", "host-secret-value")
	t.Setenv("GO_WANT_MCP_HELPER", "0")
	cfg := stdioTestConfig()
	cfg.Env["MCP_DECLARED"] = "declared-value"
	client, err := NewClient(cfg)
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tools, err := client.ListTools(ctx)
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	if len(tools) != 4 {
		t.Fatalf("tools len = %d want 4: %+v", len(tools), tools)
	}
	byName := map[string]Tool{}
	for _, tool := range tools {
		byName[tool.Name] = tool
	}
	if byName["list_items"].Title != "List Items" || byName["list_items"].InputSchema == nil {
		t.Fatalf("unexpected list_items metadata: %+v", byName["list_items"])
	}
	if _, ok := byName["read_secret"]; !ok {
		t.Fatalf("expected paginated page2 tool read_secret")
	}

	res, err := client.CallTool(ctx, "list_items", map[string]any{"limit": 1})
	if err != nil {
		t.Fatalf("CallTool: %v", err)
	}
	if res.IsError || len(res.Content) == 0 || res.Content[0]["text"] != "listed" || len(res.Raw) == 0 {
		t.Fatalf("unexpected result: %+v raw=%s", res, string(res.Raw))
	}

	envRes, err := client.CallTool(ctx, "echo_env", map[string]any{})
	if err != nil {
		t.Fatalf("CallTool echo_env: %v", err)
	}
	text, _ := envRes.Content[0]["text"].(string)
	if text != "leak=false declared=declared-value" {
		t.Fatalf("unexpected env isolation result: %q", text)
	}

	failRes, err := client.CallTool(ctx, "fail_tool", map[string]any{})
	if err != nil {
		t.Fatalf("CallTool fail_tool: %v", err)
	}
	if !failRes.IsError {
		t.Fatalf("expected isError result")
	}
	if strings.Contains(failRes.ErrorText(), "test-secret-token") {
		t.Fatalf("error text leaked token: %q", failRes.ErrorText())
	}
}

func TestStdioClientTimeoutAndClose(t *testing.T) {
	client, err := NewClient(stdioTestConfig())
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	_, err = client.CallTool(ctx, "hang", map[string]any{})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected deadline exceeded, got %v", err)
	}
	start := time.Now()
	if err := client.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if time.Since(start) > 4*time.Second {
		t.Fatalf("Close took too long: %v", time.Since(start))
	}
}

func TestNewClientRejectsUnsupportedTransportsAndURLs(t *testing.T) {
	if _, err := NewClient(Config{Transport: "sse", URL: "https://example.com/mcp"}); !errors.Is(err, ErrUnsupportedTransport) {
		t.Fatalf("sse error = %v want ErrUnsupportedTransport", err)
	}
	if _, err := NewClient(Config{Transport: "http", URL: "http://example.com/mcp", AllowLoopback: true}); err == nil {
		t.Fatal("expected non-loopback http URL to be rejected")
	}
}

func TestHTTPClientStreamableJSONAndSSE(t *testing.T) {
	const headerToken = "Bearer test-header-token"
	sessionSeen := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != headerToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if !strings.Contains(r.Header.Get("Accept"), "application/json") || !strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch req.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Mcp-Session-Id", "sess-test-123")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"protocolVersion": ProtocolVersion, "capabilities": map[string]any{"tools": map[string]any{}}},
			})
		case "notifications/initialized":
			if r.Header.Get("Mcp-Session-Id") != "sess-test-123" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			sessionSeen++
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			if r.Header.Get("Mcp-Session-Id") != "sess-test-123" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"tools": []map[string]any{
					{"name": "remote_list", "description": "list remotely"},
					{"name": "remote_delete", "description": "delete remotely"},
				}},
			})
		case "tools/call":
			if r.Header.Get("Mcp-Session-Id") != "sess-test-123" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"content": []map[string]any{{"type": "text", "text": "sse-ok"}}},
			})
			_, _ = fmt.Fprintf(w, ": ping\n\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\ndata: %s\n\n", resp)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	client, err := NewClient(Config{
		ID: "remote", Transport: "http", URL: ts.URL + "/mcp",
		Headers:       map[string]string{"Authorization": headerToken},
		AllowLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tools, err := client.ListTools(ctx)
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	if len(tools) != 2 || tools[0].Name != "remote_list" {
		t.Fatalf("unexpected tools: %+v", tools)
	}
	res, err := client.CallTool(ctx, "remote_list", map[string]any{"q": "x"})
	if err != nil {
		t.Fatalf("CallTool: %v", err)
	}
	if res.IsError || len(res.Content) == 0 || res.Content[0]["text"] != "sse-ok" {
		t.Fatalf("unexpected call result: %+v", res)
	}
	if sessionSeen != 1 {
		t.Fatalf("initialized notification count = %d want 1", sessionSeen)
	}
}

func TestManagerApplyRefreshClearAndLocalTools(t *testing.T) {
	manager := NewManager(ManagerOptions{
		AllowLoopback:  func() bool { return true },
		ToolTimeout:    func() time.Duration { return 3 * time.Second },
		ConnectTimeout: 3 * time.Second,
	})
	defer manager.Close()
	specs := []mcpconfig.Spec{
		{
			Server: mcpconfig.Server{ID: "mock-srv", Name: "Mock", Transport: "stdio", Command: os.Args[0], Args: []string{"-test.run=TestMCPHelperProcess"}},
			Env:    map[string]string{"GO_WANT_MCP_HELPER": "1", "MCP_DECLARED": "yes"},
		},
		{Server: mcpconfig.Server{ID: "legacy-sse", Name: "Legacy", Transport: "sse", URL: "https://example.com/sse"}},
		{Server: mcpconfig.Server{ID: "bad-srv", Name: "Bad", Transport: "stdio", Command: "nonexistent-mcp-command-xyz"}},
	}
	statuses := manager.Apply(context.Background(), specs)
	if statuses["mock-srv"].Status != StatusReady || statuses["mock-srv"].ToolCount != 4 {
		t.Fatalf("mock-srv status = %+v", statuses["mock-srv"])
	}
	if statuses["legacy-sse"].Status != StatusUnsupportedTransport || statuses["legacy-sse"].ErrorCode != "UNSUPPORTED_TRANSPORT" {
		t.Fatalf("legacy-sse status = %+v", statuses["legacy-sse"])
	}
	if statuses["bad-srv"].Status != StatusError || statuses["bad-srv"].ErrorCode == "" {
		t.Fatalf("bad-srv status = %+v", statuses["bad-srv"])
	}
	local := manager.LocalTools()
	foundList := false
	for _, tool := range local {
		if tool.WireName == "mcp__mock-srv__list_items" && tool.Name == "mock-srv__list_items" && tool.ServerID == "mock-srv" && tool.ToolName == "list_items" {
			foundList = true
		}
		if tool.WireName == "mcp__bad-srv__list_items" {
			t.Fatalf("failed server must not yield local tools")
		}
	}
	if !foundList {
		t.Fatalf("expected local tool mcp__mock-srv__list_items, got %+v", local)
	}
	res, err := manager.CallTool(context.Background(), "mock-srv", "list_items", map[string]any{})
	if err != nil || len(res.Content) == 0 || res.Content[0]["text"] != "listed" {
		t.Fatalf("CallTool res=%+v err=%v", res, err)
	}
	if _, err := manager.CallTool(context.Background(), "bad-srv", "list_items", nil); err == nil {
		t.Fatal("expected unavailable server error")
	}

	statuses = manager.Refresh(context.Background(), specs)
	if statuses["mock-srv"].Status != StatusReady || statuses["mock-srv"].ToolCount != 4 {
		t.Fatalf("refresh status = %+v", statuses["mock-srv"])
	}
	if err := manager.Clear(context.Background()); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	if got := manager.Status(); len(got) != 0 {
		t.Fatalf("status after clear = %+v", got)
	}
	if got := manager.LocalTools(); len(got) != 0 {
		t.Fatalf("local tools after clear = %+v", got)
	}
}

func TestSanitizeSchemaBoundsMetadata(t *testing.T) {
	schema := SanitizeSchema(map[string]any{
		"type":       "object",
		"properties": map[string]any{"q": map[string]any{"type": "string", "pattern": ".*", "description": "query"}},
		"required":   []any{"q"},
		"evil":       "drop me",
	})
	if schema["type"] != "object" || schema["evil"] != nil {
		t.Fatalf("unexpected schema: %+v", schema)
	}
	props, _ := schema["properties"].(map[string]any)
	q, _ := props["q"].(map[string]any)
	if q["pattern"] != nil || q["description"] != "query" {
		t.Fatalf("unexpected property schema: %+v", q)
	}
}
