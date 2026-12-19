package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/acp-http/internal/backend"
	"linuxwebtool.local/acp-http/internal/model"
)

type stubAdapter struct {
	name     string
	enforced bool
	chunks   []string
	err      error
}

func (s *stubAdapter) Name() string { return s.name }
func (s *stubAdapter) ReadOnlySupport(model.AgentConfig) (bool, string) {
	if s.enforced {
		return true, "stub enforced"
	}
	return false, "stub unenforced"
}
func (s *stubAdapter) Execute(_ context.Context, req backend.PromptRequest, sink backend.EventSink) (backend.PromptResult, error) {
	if s.err != nil {
		return backend.PromptResult{}, s.err
	}
	for _, c := range s.chunks {
		if err := sink.OnChunk(c); err != nil {
			return backend.PromptResult{}, err
		}
	}
	return backend.PromptResult{
		SessionID: "sess-123",
		Model:     "claude-sonnet-test",
		Usage:     map[string]any{"input_tokens": 10},
		Stop:      "end_turn",
		Text:      strings.Join(s.chunks, ""),
	}, nil
}

func TestAcpAuthSseJsonAndRedaction(t *testing.T) {
	t.Setenv("LWT_INTERNAL_SECRET", "ingress-secret-xyz")
	dir := t.TempDir()
	ws := filepath.Join(dir, "ws")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	reg := backend.NewRegistry(&stubAdapter{
		name:     "cli-direct",
		enforced: true,
		chunks:   []string{"Hello ", "ACP!"},
	}, &stubAdapter{
		name:     "stdio-acp",
		enforced: false,
	})
	srv, err := New(filepath.Join(dir, "state"), reg)
	if err != nil {
		t.Fatal(err)
	}
	cfg := model.DefaultConfig()
	cfg.AllowedRoots = []string{ws}
	if err := srv.store.SetConfig(cfg); err != nil {
		t.Fatal(err)
	}
	bearer := srv.store.GetSecrets().BearerToken
	h := srv.Handler()

	rpcPayload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "session/prompt",
		"params": map[string]any{
			"cwd":    ws,
			"agent":  "claude",
			"mode":   "plan",
			"prompt": []map[string]string{{"type": "text", "text": "ping"}},
		},
	})

	// 1. Missing auth rejected
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(rpcPayload))
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	// 2. Direct Bearer token SSE roundtrip
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(rpcPayload))
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Accept", "text/event-stream")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 SSE, got %d: %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, want := range []string{`"Hello "`, `"ACP!"`, `"sessionId":"sess-123"`, `"stopReason":"end_turn"`, "data: [DONE]"} {
		if !strings.Contains(body, want) {
			t.Fatalf("SSE output missing %s:\n%s", want, body)
		}
	}

	// 3. Ingress internal secret handoff non-streaming JSON
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(rpcPayload))
	req.Header.Set("X-LWT-Internal-Secret", "ingress-secret-xyz")
	req.Header.Set("Accept", "application/json")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"text":"Hello ACP!"`) {
		t.Fatalf("expected JSON reply, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3b. Prefix-stripped POST / (as forwarded by YARP subpath proxy) also works
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(rpcPayload))
	req.Header.Set("X-LWT-Internal-Secret", "ingress-secret-xyz")
	req.Header.Set("Accept", "application/json")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"text":"Hello ACP!"`) {
		t.Fatalf("expected stripped POST / JSON reply, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. cwd outside allowedRoots rejected
	badCwdPayload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "session/prompt",
		"params": map[string]any{"cwd": "/etc", "agent": "claude", "mode": "plan", "prompt": []map[string]string{{"type": "text", "text": "x"}}},
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(badCwdPayload))
	req.Header.Set("Authorization", "Bearer "+bearer)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed cwd, got %d", rec.Code)
	}

	// 5. stdio-acp unenforced read-only blocked fail-closed
	stdioPayload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "session/prompt",
		"params": map[string]any{"cwd": ws, "agent": "opencode-acp", "mode": "plan", "prompt": []map[string]string{{"type": "text", "text": "x"}}},
	})
	// Enable opencode-acp first
	for i := range cfg.Agents {
		if cfg.Agents[i].ID == "opencode-acp" {
			cfg.Agents[i].Enabled = true
		}
	}
	_ = srv.store.SetConfig(cfg)
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(stdioPayload))
	req.Header.Set("Authorization", "Bearer "+bearer)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "read-only not enforced") {
		t.Fatalf("expected fail-closed 403, got %d: %s", rec.Code, rec.Body.String())
	}

	// 6. Error redaction hides bearer token
	errReg := backend.NewRegistry(&stubAdapter{
		name:     "cli-direct",
		enforced: true,
		err:      errors.New("upstream leaked " + bearer),
	})
	srv2, _ := New(filepath.Join(dir, "state2"), errReg)
	_ = srv2.store.SetConfig(cfg)
	b2 := srv2.store.GetSecrets().BearerToken
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(rpcPayload))
	req.Header.Set("Authorization", "Bearer "+b2)
	req.Header.Set("Accept", "application/json")
	srv2.Handler().ServeHTTP(rec, req)
	if strings.Contains(rec.Body.String(), b2) {
		t.Fatalf("secret leaked in error response: %s", rec.Body.String())
	}
}

func TestStdioAcpSubprocessRoundtrip(t *testing.T) {
	dir := t.TempDir()
	mockScript := filepath.Join(dir, "mock-acp.py")
	script := `#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    mid = msg.get("id")
    m = msg.get("method")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"protocolVersion":1}}), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"sessionId":"stdio-s1"}}), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"stdio-s1","update":{"content":{"text":"STDIO-"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"stdio-s1","update":{"content":{"text":"OK"}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"stopReason":"end_turn","sessionId":"stdio-s1"}}), flush=True)
        break
`
	if err := os.WriteFile(mockScript, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	adapter := backend.NewStdioAcpAdapter()
	var got strings.Builder
	res, err := adapter.Execute(context.Background(), backend.PromptRequest{
		Cwd:    dir,
		Prompt: "hello",
		Mode:   "workspace-write",
		Agent:  model.AgentConfig{ID: "mock", Backend: "stdio-acp", Kind: "custom", Binary: "python3", Args: []string{mockScript}, Enabled: true},
	}, funcSink(func(text string) error {
		got.WriteString(text)
		return nil
	}))
	if err != nil {
		t.Fatalf("stdio-acp execute failed: %v", err)
	}
	if res.SessionID != "stdio-s1" || got.String() != "STDIO-OK" {
		t.Fatalf("unexpected stdio-acp result: sid=%q text=%q", res.SessionID, got.String())
	}
}
