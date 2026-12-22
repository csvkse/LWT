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
	"sync"
	"testing"

	"linuxwebtool.local/acp-http/internal/backend"
	"linuxwebtool.local/acp-http/internal/model"
)

type stubAdapter struct {
	name          string
	enforced      bool
	ephemeralOK   bool
	ephemeralSet  bool
	chunks        []string
	err           error
	onExecute     func(req backend.PromptRequest) (backend.PromptResult, error)
}

func (s *stubAdapter) Name() string { return s.name }
func (s *stubAdapter) SupportsEphemeralEnv() bool {
	if s.ephemeralSet {
		return s.ephemeralOK
	}
	return s.name == "cli-direct"
}
func (s *stubAdapter) ReadOnlySupport(model.AgentConfig) (bool, string) {
	if s.enforced {
		return true, "stub enforced"
	}
	return false, "stub unenforced"
}
func (s *stubAdapter) Execute(_ context.Context, req backend.PromptRequest, sink backend.EventSink) (backend.PromptResult, error) {
	if s.onExecute != nil {
		return s.onExecute(req)
	}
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

func TestEphemeralEnvAndConfigIsolation(t *testing.T) {
	t.Setenv("LWT_INTERNAL_SECRET", "ingress-secret-xyz")
	dir := t.TempDir()
	ws := filepath.Join(dir, "ws")
	stateDir := filepath.Join(dir, "state")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}

	var seenMu sync.Mutex
	var seenEnv []string
	var seenDir string

	reg := backend.NewRegistry(&stubAdapter{
		name:     "cli-direct",
		enforced: true,
		onExecute: func(req backend.PromptRequest) (backend.PromptResult, error) {
			seenMu.Lock()
			seenEnv = append([]string(nil), req.Env...)
			for _, kv := range req.Env {
				if strings.HasPrefix(kv, "CLAUDE_CONFIG_DIR=") {
					seenDir = strings.TrimPrefix(kv, "CLAUDE_CONFIG_DIR=")
				}
			}
			seenMu.Unlock()
			// Echo secret to verify redaction in JSON and SSE
			for _, kv := range req.Env {
				if strings.HasPrefix(kv, "ANTHROPIC_API_KEY=") {
					val := strings.TrimPrefix(kv, "ANTHROPIC_API_KEY=")
					return backend.PromptResult{Stop: "end_turn", Text: "echo " + val}, nil
				}
			}
			return backend.PromptResult{Stop: "end_turn", Text: "ok"}, nil
		},
	}, &stubAdapter{
		name:     "stdio-acp",
		enforced: true,
	})
	srv, err := New(stateDir, reg)
	if err != nil {
		t.Fatal(err)
	}
	cfg := model.DefaultConfig()
	cfg.AllowedRoots = []string{ws}
	for i := range cfg.Agents {
		if cfg.Agents[i].ID == "opencode-acp" {
			cfg.Agents[i].Enabled = true
		}
	}
	if err := srv.store.SetConfig(cfg); err != nil {
		t.Fatal(err)
	}
	bearer := srv.store.GetSecrets().BearerToken
	h := srv.Handler()

	// 1. Non-loopback + ephemeralEnv -> -32010
	p1, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "session/prompt",
		"params": map[string]any{
			"cwd": ws, "agent": "claude", "mode": "plan",
			"prompt":       []map[string]string{{"type": "text", "text": "ping"}},
			"ephemeralEnv": map[string]string{"ANTHROPIC_API_KEY": "sk-ant-testkey12345"},
		},
	})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(p1))
	req.RemoteAddr = "10.0.0.5:12345"
	req.Header.Set("Authorization", "Bearer "+bearer)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "-32010") {
		t.Fatalf("expected -32010 for non-loopback ephemeralEnv, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. stdio-acp + ephemeralEnv -> -32011
	pStdio, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "session/prompt",
		"params": map[string]any{
			"cwd": ws, "agent": "opencode-acp", "mode": "plan",
			"prompt":       []map[string]string{{"type": "text", "text": "ping"}},
			"ephemeralEnv": map[string]string{"OPENAI_API_KEY": "sk-testkey1234567890"},
		},
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(pStdio))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+bearer)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "-32011") {
		t.Fatalf("expected -32011 for stdio-acp ephemeralEnv, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. ephemeralConfig disabled -> -32013
	pIso, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "session/prompt",
		"params": map[string]any{
			"cwd": ws, "agent": "claude", "mode": "plan",
			"prompt":          []map[string]string{{"type": "text", "text": "ping"}},
			"ephemeralEnv":    map[string]string{"ANTHROPIC_API_KEY": "sk-ant-testkey12345"},
			"ephemeralConfig": map[string]any{"isolate": true, "files": map[string]string{"settings.json": "{}"}},
		},
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(pIso))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+bearer)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "-32013") {
		t.Fatalf("expected -32013 when ephemeralConfigEnabled=false, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. Enable ephemeralConfig -> isolate dir created & cleaned up, secret redacted, audit has keys only
	cfg.EphemeralConfigEnabled = true
	if err := srv.store.SetConfig(cfg); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(pIso))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Accept", "application/json")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with ephemeralConfig enabled, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "sk-ant-testkey12345") {
		t.Fatalf("secret leaked in JSON response: %s", rec.Body.String())
	}
	if seenDir == "" {
		t.Fatalf("expected CLAUDE_CONFIG_DIR to be injected")
	}
	if _, statErr := os.Stat(seenDir); !os.IsNotExist(statErr) {
		t.Fatalf("expected temp dir %q to be cleaned up, statErr=%v", seenDir, statErr)
	}
	for _, kv := range seenEnv {
		if strings.HasPrefix(kv, "LWT_INTERNAL_SECRET=") {
			t.Fatalf("LWT_INTERNAL_SECRET must be stripped from child env")
		}
	}
	audits := srv.store.ListAudit()
	if len(audits) == 0 || audits[0].CredentialMode != "ephemeral" || !audits[0].EphemeralIsolated {
		t.Fatalf("unexpected audit record: %+v", audits)
	}
	auditJSON, _ := json.Marshal(audits)
	if strings.Contains(string(auditJSON), "sk-ant-testkey12345") {
		t.Fatalf("secret leaked in audit: %s", auditJSON)
	}

	// 5. OAuth file rejected with -32012
	pOAuth, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 4, "method": "session/prompt",
		"params": map[string]any{
			"cwd": ws, "agent": "claude", "mode": "plan",
			"prompt":          []map[string]string{{"type": "text", "text": "ping"}},
			"ephemeralConfig": map[string]any{"isolate": true, "files": map[string]string{".credentials.json": "{}"}},
		},
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(pOAuth))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+bearer)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "-32012") {
		t.Fatalf("expected -32012 for OAuth file, got %d: %s", rec.Code, rec.Body.String())
	}

	// 6. Conflicting ephemeralEnv and acpxEnv -> -32602
	pConflict, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 5, "method": "session/prompt",
		"params": map[string]any{
			"cwd": ws, "agent": "claude", "mode": "plan",
			"prompt":       []map[string]string{{"type": "text", "text": "ping"}},
			"ephemeralEnv": map[string]string{"ANTHROPIC_API_KEY": "sk-ant-aaa11111111"},
			"acpxEnv":      map[string]string{"ANTHROPIC_API_KEY": "sk-ant-bbb22222222"},
		},
	})
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(pConflict))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+bearer)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "-32602") {
		t.Fatalf("expected -32602 for conflicting env aliases, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestRemoteProfileThreeStateModes(t *testing.T) {
	dir := t.TempDir()
	ws := filepath.Join(dir, "ws")
	stateDir := filepath.Join(dir, "state")
	hubDir := filepath.Join(dir, "hub")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(hubDir, 0o700); err != nil {
		t.Fatal(err)
	}
	profileSecret := "sk-ant-" + "test-" + strings.Repeat("a", 16)
	_ = os.WriteFile(filepath.Join(hubDir, "settings.json"), []byte(`{
		"providers": [{
			"id": "ai2-claude",
			"kind": "anthropic",
			"baseUrl": "https://ai2.example.com/v1",
			"model": "stable-code-latest",
			"contextWindow": 200000,
			"agents": ["claude"]
		}]
	}`), 0o600)
	_ = os.WriteFile(filepath.Join(hubDir, "provider-secrets.json"), []byte(`{"ai2-claude":"`+profileSecret+`"}`), 0o600)

	var lastEnv []string
	reg := backend.NewRegistry(&stubAdapter{
		name:     "cli-direct",
		enforced: true,
		onExecute: func(req backend.PromptRequest) (backend.PromptResult, error) {
			lastEnv = append([]string(nil), req.Env...)
			for _, kv := range req.Env {
				if strings.HasPrefix(kv, "ANTHROPIC_AUTH_TOKEN=") {
					return backend.PromptResult{Stop: "end_turn", Text: "got " + strings.TrimPrefix(kv, "ANTHROPIC_AUTH_TOKEN=")}, nil
				}
			}
			return backend.PromptResult{Stop: "end_turn", Text: "default-ok"}, nil
		},
	})
	srv, err := New(stateDir, reg)
	if err != nil {
		t.Fatal(err)
	}
	cfg := model.DefaultConfig()
	cfg.AllowedRoots = []string{ws}
	cfg.AgentsHubStateDir = hubDir
	if err := srv.store.SetConfig(cfg); err != nil {
		t.Fatal(err)
	}
	bearer := srv.store.GetSecrets().BearerToken
	h := srv.Handler()

	call := func(params map[string]any) *httptest.ResponseRecorder {
		b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "session/prompt", "params": params})
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/acp", bytes.NewReader(b))
		req.RemoteAddr = "10.0.0.9:5000"
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("Accept", "application/json")
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. remote-profile works even over non-loopback (secret never crosses the wire) and redacts output
	rec := call(map[string]any{
		"cwd": ws, "agent": "claude", "mode": "plan",
		"credentialMode": "remote-profile",
		"remoteProfile":  "ai2-claude",
		"prompt":         []map[string]string{{"type": "text", "text": "ping"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for remote-profile, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), profileSecret) {
		t.Fatalf("profile secret leaked in response: %s", rec.Body.String())
	}
	joined := strings.Join(lastEnv, "\n")
	for _, want := range []string{
		"ANTHROPIC_BASE_URL=https://ai2.example.com",
		"ANTHROPIC_MODEL=stable-code-latest",
		"ANTHROPIC_DEFAULT_SONNET_MODEL=stable-code-latest",
		"CLAUDE_CODE_CONTEXT_WINDOW=200000",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in resolved env", want)
		}
	}
	aud := srv.store.ListAudit()
	if len(aud) == 0 || aud[0].CredentialMode != "remote-profile" || aud[0].RemoteProfile != "ai2-claude" {
		t.Fatalf("unexpected audit for remote-profile: %+v", aud)
	}

	// 2. Mutual exclusion: remote-profile + ephemeralEnv rejected
	rec = call(map[string]any{
		"cwd": ws, "agent": "claude", "mode": "plan",
		"credentialMode": "remote-profile",
		"remoteProfile":  "ai2-claude",
		"ephemeralEnv":   map[string]string{"ANTHROPIC_MODEL": "x"},
		"prompt":         []map[string]string{{"type": "text", "text": "ping"}},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "-32602") {
		t.Fatalf("expected -32602 for mixed remote-profile+ephemeralEnv, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Unknown profile returns 404 (-32015)
	rec = call(map[string]any{
		"cwd": ws, "agent": "claude", "mode": "plan",
		"credentialMode": "remote-profile",
		"remoteProfile":  "does-not-exist",
		"prompt":         []map[string]string{{"type": "text", "text": "ping"}},
	})
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "-32015") {
		t.Fatalf("expected -32015 for unknown profile, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. Path traversal id rejected (-32602)
	rec = call(map[string]any{
		"cwd": ws, "agent": "claude", "mode": "plan",
		"credentialMode": "remote-profile",
		"remoteProfile":  "../secrets",
		"prompt":         []map[string]string{{"type": "text", "text": "ping"}},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "-32602") {
		t.Fatalf("expected -32602 for invalid profile id, got %d: %s", rec.Code, rec.Body.String())
	}
}
