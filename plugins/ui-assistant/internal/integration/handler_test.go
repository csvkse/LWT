package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"linuxwebtool.local/ui-assistant/internal/audit"
	"linuxwebtool.local/ui-assistant/internal/mcpconfig"
	"linuxwebtool.local/ui-assistant/internal/store"
)

type fakeHook struct {
	mu           sync.Mutex
	applyCalls   int
	refreshCalls int
	clearCalls   int
	lastApplied  []mcpconfig.Spec
	status       map[string]RuntimeStatus
	applyStatus  map[string]RuntimeStatus
}

func (f *fakeHook) Apply(_ context.Context, servers []mcpconfig.Spec) map[string]RuntimeStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.applyCalls++
	f.lastApplied = servers
	out := map[string]RuntimeStatus{}
	for k, v := range f.applyStatus {
		out[k] = v
	}
	if f.status == nil {
		f.status = map[string]RuntimeStatus{}
	}
	for k, v := range out {
		f.status[k] = v
	}
	return out
}

func (f *fakeHook) Refresh(_ context.Context, servers []mcpconfig.Spec) map[string]RuntimeStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.refreshCalls++
	out := map[string]RuntimeStatus{}
	for _, srv := range servers {
		out[srv.ID] = RuntimeStatus{Status: StatusReady, ToolCount: 2}
	}
	if f.status == nil {
		f.status = map[string]RuntimeStatus{}
	}
	for k, v := range out {
		f.status[k] = v
	}
	return out
}

func (f *fakeHook) Clear(_ context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clearCalls++
	f.status = map[string]RuntimeStatus{}
	return nil
}

func (f *fakeHook) Status() map[string]RuntimeStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]RuntimeStatus{}
	for k, v := range f.status {
		out[k] = v
	}
	return out
}

func (f *fakeHook) calls() (int, int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.applyCalls, f.refreshCalls, f.clearCalls
}

type integrationEnv struct {
	t         *testing.T
	dir       string
	store     *store.Store
	auditPath string
	ts        *httptest.Server
}

func newIntegrationEnv(t *testing.T, hook Hook) *integrationEnv {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	auditPath := filepath.Join(dir, "audit", "audit.jsonl")
	auditLog, err := audit.Open(auditPath)
	if err != nil {
		t.Fatalf("audit.Open: %v", err)
	}
	h := New(Options{Store: st, Audit: auditLog, Version: "test", Hook: hook})
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/internal/integration/status", h.HandleStatus)
	mux.HandleFunc("POST /api/internal/integration/model/apply", h.HandleModelApply)
	mux.HandleFunc("POST /api/internal/integration/model/restore", h.HandleModelRestore)
	mux.HandleFunc("POST /api/internal/integration/mcp/sync", h.HandleMCPSync)
	mux.HandleFunc("POST /api/internal/integration/mcp/refresh", h.HandleMCPRefresh)
	mux.HandleFunc("POST /api/internal/integration/mcp/clear", h.HandleMCPClear)
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return &integrationEnv{t: t, dir: dir, store: st, auditPath: auditPath, ts: ts}
}

func (e *integrationEnv) post(path string, body any) (int, []byte) {
	e.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(http.MethodPost, e.ts.URL+path, reader)
	if err != nil {
		e.t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatalf("post %s: %v", path, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, data
}

func decodeMap(t *testing.T, data []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("decode response %q: %v", string(data), err)
	}
	return out
}

func errorCode(t *testing.T, data []byte) string {
	t.Helper()
	m := decodeMap(t, data)
	errObj, _ := m["error"].(map[string]any)
	code, _ := errObj["code"].(string)
	return code
}

func (e *integrationEnv) assertAuditClean(secrets ...string) {
	e.t.Helper()
	raw, err := os.ReadFile(e.auditPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		e.t.Fatalf("read audit: %v", err)
	}
	for _, secret := range secrets {
		if strings.Contains(string(raw), secret) {
			e.t.Fatalf("audit log leaks secret material")
		}
	}
}

func setupInitialModel(t *testing.T, st *store.Store, withKey bool) (store.Config, string) {
	t.Helper()
	allowR3 := true
	base := "https://initial.example.com/v1"
	model := "initial-model"
	ctx := 32000
	cfg, err := st.Update(store.ConfigUpdate{BaseURL: &base, Model: &model, ContextWindow: &ctx, AllowR3: &allowR3})
	if err != nil {
		t.Fatalf("initial Update: %v", err)
	}
	key := ""
	if withKey {
		key = "test-initial-key-0123456789"
		if err := st.SetAPIKey(key); err != nil {
			t.Fatalf("SetAPIKey: %v", err)
		}
	}
	return cfg.Config, key
}

func TestModelApplyRestoreAtomicAndNoKeyEcho(t *testing.T) {
	env := newIntegrationEnv(t, nil)
	initialCfg, initialKey := setupInitialModel(t, env.store, true)
	appliedKey := "test-applied-key-0123456789"
	const profileID = "gateway-main"

	code, body := env.post("/api/internal/integration/model/apply", map[string]any{
		"source":        "agents-hub",
		"profileId":     profileID,
		"provider":      "openai-compatible",
		"baseUrl":       "https://api.example.com/v1",
		"model":         "new-model",
		"contextWindow": 64000,
		"apiKey":        appliedKey,
		"clearKey":      false,
	})
	if code != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", code, body)
	}
	if strings.Contains(string(body), appliedKey) || strings.Contains(string(body), initialKey) {
		t.Fatal("apply response echoes key material")
	}
	resp := decodeMap(t, body)
	if resp["applied"] != true || resp["hasKey"] != true || resp["managedBy"] != "agents-hub" {
		t.Fatalf("unexpected apply response: %v", resp)
	}
	if resp["model"] != "new-model" || resp["baseUrl"] != "https://api.example.com/v1" {
		t.Fatalf("unexpected model fields: %v", resp)
	}
	if int(resp["contextWindow"].(float64)) != 64000 {
		t.Fatalf("unexpected contextWindow: %v", resp["contextWindow"])
	}
	if rev, _ := resp["revision"].(string); !strings.HasPrefix(rev, "sha256:") {
		t.Fatalf("revision should be sha256, got %q", rev)
	}

	// Model fields updated, policy fields untouched.
	after := env.store.Config()
	if after.AllowR3 != initialCfg.AllowR3 || after.AllowAutoApprove != initialCfg.AllowAutoApprove || after.DefaultMode != initialCfg.DefaultMode {
		t.Fatal("apply modified security policy fields")
	}
	if after.Model != "new-model" || after.BaseURL != "https://api.example.com/v1" || after.ContextWindow != 64000 || after.ManagedBy != "agents-hub" {
		t.Fatalf("stored config mismatch: %+v", after)
	}
	key, err := env.store.APIKey()
	if err != nil || key != appliedKey {
		t.Fatalf("stored key mismatch: %v", err)
	}

	// Backup is encrypted and never plaintext.
	backupRaw, err := os.ReadFile(filepath.Join(env.dir, store.ModelBackupSecretName+".enc"))
	if err != nil {
		t.Fatalf("backup not created: %v", err)
	}
	if !strings.HasPrefix(string(backupRaw), "v1:") {
		t.Fatal("backup entry is not vault-encrypted")
	}
	for _, secret := range []string{initialKey, "initial-model", "initial.example.com"} {
		if strings.Contains(string(backupRaw), secret) {
			t.Fatalf("backup file leaks plaintext")
		}
	}
	env.assertAuditClean(initialKey, appliedKey)

	// Restore brings back initial config and key, removes backup and managedBy.
	code, body = env.post("/api/internal/integration/model/restore", map[string]any{"source": "agents-hub"})
	if code != http.StatusOK {
		t.Fatalf("restore status=%d body=%s", code, body)
	}
	restored := decodeMap(t, body)
	if restored["restored"] != true || restored["ok"] != true {
		t.Fatalf("unexpected restore response: %v", restored)
	}
	if strings.Contains(string(body), initialKey) || strings.Contains(string(body), appliedKey) {
		t.Fatal("restore response echoes key material")
	}
	restoredCfg := env.store.Config()
	if restoredCfg.Model != initialCfg.Model || restoredCfg.BaseURL != initialCfg.BaseURL || restoredCfg.ContextWindow != initialCfg.ContextWindow {
		t.Fatalf("restore did not bring back config: %+v", restoredCfg)
	}
	if restoredCfg.ManagedBy != "" {
		t.Fatalf("managedBy should be cleared after restore: %q", restoredCfg.ManagedBy)
	}
	restoredKey, err := env.store.APIKey()
	if err != nil || restoredKey != initialKey {
		t.Fatalf("restore did not bring back key: %v", err)
	}
	if _, err := os.Stat(filepath.Join(env.dir, store.ModelBackupSecretName+".enc")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("backup should be deleted after restore, err=%v", err)
	}

	// Restore is idempotent.
	code, body = env.post("/api/internal/integration/model/restore", map[string]any{"source": "agents-hub"})
	if code != http.StatusOK {
		t.Fatalf("second restore status=%d body=%s", code, body)
	}
	if decodeMap(t, body)["restored"] != false {
		t.Fatalf("second restore should be restored:false, body=%s", body)
	}
	env.assertAuditClean(initialKey, appliedKey)
}

func TestModelApplyPreservesKeyAndClearKey(t *testing.T) {
	env := newIntegrationEnv(t, nil)
	_, initialKey := setupInitialModel(t, env.store, true)

	// Omit key, clearKey=false -> keep existing key.
	code, body := env.post("/api/internal/integration/model/apply", map[string]any{
		"source":   "agents-hub",
		"provider": "openai-compatible",
		"baseUrl":  "https://api.example.com/v1",
		"model":    "model-two",
	})
	if code != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", code, body)
	}
	if decodeMap(t, body)["hasKey"] != true {
		t.Fatal("existing key should be preserved")
	}
	if key, err := env.store.APIKey(); err != nil || key != initialKey {
		t.Fatal("existing key changed when omitted")
	}

	// clearKey=true -> key removed; contextWindow 0 keeps previous value.
	code, body = env.post("/api/internal/integration/model/apply", map[string]any{
		"source":        "agents-hub",
		"provider":      "openai-compatible",
		"baseUrl":       "https://api.example.com/v1",
		"model":         "model-three",
		"contextWindow": 0,
		"clearKey":      true,
	})
	if code != http.StatusOK {
		t.Fatalf("clear apply status=%d body=%s", code, body)
	}
	if decodeMap(t, body)["hasKey"] != false {
		t.Fatal("clearKey should clear key")
	}
	if env.store.HasAPIKey() {
		t.Fatal("key still present after clearKey")
	}
	if env.store.Config().ContextWindow != 32000 {
		t.Fatalf("contextWindow 0 should keep prior value, got %d", env.store.Config().ContextWindow)
	}

	// Restore brings back the initial key and config.
	code, body = env.post("/api/internal/integration/model/restore", map[string]any{"source": "agents-hub"})
	if code != http.StatusOK || decodeMap(t, body)["restored"] != true {
		t.Fatalf("restore failed: status=%d body=%s", code, body)
	}
	if key, err := env.store.APIKey(); err != nil || key != initialKey {
		t.Fatal("restore should reinstate initial key")
	}
}

func TestModelRestoreWithoutInitialKey(t *testing.T) {
	env := newIntegrationEnv(t, nil)
	setupInitialModel(t, env.store, false)

	code, body := env.post("/api/internal/integration/model/apply", map[string]any{
		"source":   "agents-hub",
		"provider": "openai-compatible",
		"baseUrl":  "https://api.example.com/v1",
		"model":    "model-two",
		"apiKey":   "test-applied-key-0123456789",
	})
	if code != http.StatusOK || decodeMap(t, body)["hasKey"] != true {
		t.Fatalf("apply failed: status=%d body=%s", code, body)
	}
	code, body = env.post("/api/internal/integration/model/restore", map[string]any{"source": "agents-hub"})
	if code != http.StatusOK || decodeMap(t, body)["restored"] != true {
		t.Fatalf("restore failed: status=%d body=%s", code, body)
	}
	if env.store.HasAPIKey() {
		t.Fatal("restore should clear key when pre-takeover snapshot had none")
	}
	if env.store.Config().Model != "initial-model" {
		t.Fatalf("restore config mismatch: %q", env.store.Config().Model)
	}
}

func TestModelApplyValidationErrorsLeaveStateUntouched(t *testing.T) {
	env := newIntegrationEnv(t, nil)
	initialCfg, initialKey := setupInitialModel(t, env.store, true)

	cases := []struct {
		name     string
		body     map[string]any
		wantCode int
		wantErr  string
	}{
		{
			name:     "wrong source",
			body:     map[string]any{"source": "other", "provider": "openai-compatible", "baseUrl": "https://api.example.com/v1", "model": "m"},
			wantCode: http.StatusBadRequest,
			wantErr:  "INVALID_REQUEST",
		},
		{
			name:     "unsupported provider",
			body:     map[string]any{"source": "agents-hub", "provider": "anthropic", "baseUrl": "https://api.example.com/v1", "model": "m"},
			wantCode: http.StatusBadRequest,
			wantErr:  CodeUnsupportedProvider,
		},
		{
			name:     "invalid base url http public",
			body:     map[string]any{"source": "agents-hub", "provider": "openai-compatible", "baseUrl": "http://api.example.com/v1", "model": "m"},
			wantCode: http.StatusBadRequest,
			wantErr:  "INVALID_CONFIG",
		},
		{
			name:     "empty model",
			body:     map[string]any{"source": "agents-hub", "provider": "openai-compatible", "baseUrl": "https://api.example.com/v1", "model": "  "},
			wantCode: http.StatusBadRequest,
			wantErr:  "INVALID_CONFIG",
		},
		{
			name:     "negative context window",
			body:     map[string]any{"source": "agents-hub", "provider": "openai-compatible", "baseUrl": "https://api.example.com/v1", "model": "m", "contextWindow": -1},
			wantCode: http.StatusBadRequest,
			wantErr:  "INVALID_CONFIG",
		},
		{
			name:     "short api key",
			body:     map[string]any{"source": "agents-hub", "provider": "openai-compatible", "baseUrl": "https://api.example.com/v1", "model": "m", "apiKey": "short"},
			wantCode: http.StatusBadRequest,
			wantErr:  "INVALID_CONFIG",
		},
		{
			name:     "multiline api key",
			body:     map[string]any{"source": "agents-hub", "provider": "openai-compatible", "baseUrl": "https://api.example.com/v1", "model": "m", "apiKey": "test-key-line-1\ntest-key-line-2"},
			wantCode: http.StatusBadRequest,
			wantErr:  "INVALID_CONFIG",
		},
		{
			name:     "wrong source restore",
			body:     map[string]any{"source": "other"},
			wantCode: http.StatusBadRequest,
			wantErr:  "INVALID_REQUEST",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := "/api/internal/integration/model/apply"
			if tc.name == "wrong source restore" {
				path = "/api/internal/integration/model/restore"
			}
			code, body := env.post(path, tc.body)
			if code != tc.wantCode {
				t.Fatalf("status=%d want=%d body=%s", code, tc.wantCode, body)
			}
			if got := errorCode(t, body); got != tc.wantErr {
				t.Fatalf("error code=%q want=%q body=%s", got, tc.wantErr, body)
			}
			if strings.Contains(string(body), "short") && strings.Contains(string(body), "apiKey must") {
				// message wording is fine; ensure secret material never echoed.
			}
			if strings.Contains(string(body), initialKey) || strings.Contains(string(body), "test-key-line-1") {
				t.Fatal("error response echoes key material")
			}
			cfg := env.store.Config()
			if cfg.Model != initialCfg.Model || cfg.BaseURL != initialCfg.BaseURL || cfg.ManagedBy != "" {
				t.Fatalf("config mutated by rejected apply: %+v", cfg)
			}
			if key, err := env.store.APIKey(); err != nil || key != initialKey {
				t.Fatal("key mutated by rejected apply")
			}
		})
	}
	if _, err := os.Stat(filepath.Join(env.dir, store.ModelBackupSecretName+".enc")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected apply should not create backup, err=%v", err)
	}
	env.assertAuditClean(initialKey)
}

func validMCPServers() []map[string]any {
	return []map[string]any{
		{
			"id":        "browser-playwright",
			"name":      "LWT Browser (Playwright)",
			"transport": "stdio",
			"command":   "npx",
			"args":      []string{"-y", "@playwright/mcp@latest"},
			"env":       map[string]string{"MCP_TOKEN": "test-secret-env-value-0123"},
		},
		{
			"id":        "remote-docs",
			"name":      "Docs MCP",
			"transport": "http",
			"url":       "https://mcp.example.com/mcp",
			"headers":   map[string]string{"Authorization": "Bearer test-secret-header-value-0123"},
		},
	}
}

func TestMCPSyncRefreshClearLifecycle(t *testing.T) {
	hook := &fakeHook{
		applyStatus: map[string]RuntimeStatus{
			"browser-playwright": {Status: StatusReady, ToolCount: 3},
			"remote-docs":        {Status: StatusReady, ToolCount: 2},
		},
	}
	env := newIntegrationEnv(t, hook)
	rev := "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	payload := map[string]any{
		"source":   "agents-hub",
		"revision": rev,
		"servers":  validMCPServers(),
	}
	code, body := env.post("/api/internal/integration/mcp/sync", payload)
	if code != http.StatusOK {
		t.Fatalf("sync status=%d body=%s", code, body)
	}
	for _, secret := range []string{"test-secret-env-value-0123", "test-secret-header-value-0123"} {
		if strings.Contains(string(body), secret) {
			t.Fatal("sync response leaks secret value")
		}
	}
	res := decodeMap(t, body)
	if res["ok"] != true || res["unchanged"] != false || int(res["saved"].(float64)) != 2 || int(res["removed"].(float64)) != 0 {
		t.Fatalf("unexpected sync response: %v", res)
	}
	if int(res["toolCount"].(float64)) != 5 {
		t.Fatalf("expected toolCount=5, got %v", res["toolCount"])
	}
	applyCalls, refreshCalls, clearCalls := hook.calls()
	if applyCalls != 1 || refreshCalls != 0 || clearCalls != 0 {
		t.Fatalf("unexpected hook calls apply=%d refresh=%d clear=%d", applyCalls, refreshCalls, clearCalls)
	}

	// Same revision and content -> unchanged, no hook Apply call.
	code, body = env.post("/api/internal/integration/mcp/sync", payload)
	if code != http.StatusOK {
		t.Fatalf("second sync status=%d body=%s", code, body)
	}
	if decodeMap(t, body)["unchanged"] != true {
		t.Fatalf("expected unchanged:true, body=%s", body)
	}
	applyCalls, _, _ = hook.calls()
	if applyCalls != 1 {
		t.Fatalf("unchanged sync must not re-apply hook, calls=%d", applyCalls)
	}

	// Status reflects registry + runtime.
	code, body = env.post("/api/internal/integration/status", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("status=%d body=%s", code, body)
	}
	if strings.Contains(string(body), "test-secret") {
		t.Fatal("status response leaks secret value")
	}
	st := decodeMap(t, body)
	if st["plugin"] != "ui-assistant" {
		t.Fatalf("unexpected plugin field: %v", st["plugin"])
	}
	mcpObj := st["mcp"].(map[string]any)
	if mcpObj["managedBy"] != "agents-hub" || mcpObj["revision"] != rev || int(mcpObj["serverCount"].(float64)) != 2 || int(mcpObj["toolCount"].(float64)) != 5 {
		t.Fatalf("unexpected mcp status: %v", mcpObj)
	}
	modelObj := st["model"].(map[string]any)
	if _, has := modelObj["hasKey"]; !has {
		t.Fatal("model status missing hasKey")
	}
	if strings.Contains(string(body), "test-applied-key") {
		t.Fatal("model status leaks key")
	}

	// Refresh re-probes servers.
	code, body = env.post("/api/internal/integration/mcp/refresh", map[string]any{"source": "agents-hub"})
	if code != http.StatusOK {
		t.Fatalf("refresh status=%d body=%s", code, body)
	}
	if int(decodeMap(t, body)["toolCount"].(float64)) != 4 {
		t.Fatalf("refresh toolCount should reflect refreshed statuses, body=%s", body)
	}
	_, refreshCalls, _ = hook.calls()
	if refreshCalls != 1 {
		t.Fatalf("expected refresh hook call, got %d", refreshCalls)
	}

	// Clear removes servers and secrets.
	code, body = env.post("/api/internal/integration/mcp/clear", map[string]any{"source": "agents-hub"})
	if code != http.StatusOK {
		t.Fatalf("clear status=%d body=%s", code, body)
	}
	if decodeMap(t, body)["ok"] != true || int(decodeMap(t, body)["removed"].(float64)) != 2 {
		t.Fatalf("unexpected clear response: %s", body)
	}
	_, _, clearCalls = hook.calls()
	if clearCalls != 1 {
		t.Fatalf("expected clear hook call, got %d", clearCalls)
	}
	code, body = env.post("/api/internal/integration/status", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("status after clear: %d %s", code, body)
	}
	mcpObj = decodeMap(t, body)["mcp"].(map[string]any)
	if int(mcpObj["serverCount"].(float64)) != 0 || int(mcpObj["toolCount"].(float64)) != 0 {
		t.Fatalf("expected empty mcp after clear: %v", mcpObj)
	}
	if _, err := os.Stat(filepath.Join(env.dir, mcpconfig.FileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("mcp_servers.json should be removed after clear, err=%v", err)
	}
	if env.store.Vault().Has(mcpconfig.SecretsSecretName) {
		t.Fatal("vault mcp-secrets should be removed after clear")
	}
	env.assertAuditClean("test-secret-env-value-0123", "test-secret-header-value-0123")
}

func TestMCPSyncSSEAndNoHookDefaults(t *testing.T) {
	env := newIntegrationEnv(t, nil)
	servers := append(validMCPServers(), map[string]any{
		"id":        "legacy-sse",
		"name":      "Legacy SSE",
		"transport": "sse",
		"url":       "https://mcp.example.com/sse",
	})
	code, body := env.post("/api/internal/integration/mcp/sync", map[string]any{
		"source":   "agents-hub",
		"revision": "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
		"servers":  servers,
	})
	if code != http.StatusOK {
		t.Fatalf("sync status=%d body=%s", code, body)
	}
	res := decodeMap(t, body)
	items := res["servers"].([]any)
	if len(items) != 3 {
		t.Fatalf("expected 3 server statuses, got %d", len(items))
	}
	byID := map[string]map[string]any{}
	for _, it := range items {
		m := it.(map[string]any)
		byID[m["id"].(string)] = m
	}
	if byID["legacy-sse"]["status"] != StatusUnsupportedTransport {
		t.Fatalf("sse should be unsupported_transport: %v", byID["legacy-sse"])
	}
	if byID["browser-playwright"]["status"] != StatusError || byID["browser-playwright"]["errorCode"] != "MCP_CLIENT_UNAVAILABLE" {
		t.Fatalf("stdio without hook should report unavailable: %v", byID["browser-playwright"])
	}
	if int(res["toolCount"].(float64)) != 0 {
		t.Fatalf("no hook should yield toolCount 0, got %v", res["toolCount"])
	}
}

func TestMCPInvalidSnapshotRejectedAndStatePreserved(t *testing.T) {
	env := newIntegrationEnv(t, nil)
	rev := "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
	good := map[string]any{"source": "agents-hub", "revision": rev, "servers": validMCPServers()}
	if code, body := env.post("/api/internal/integration/mcp/sync", good); code != http.StatusOK {
		t.Fatalf("initial sync failed: %d %s", code, body)
	}

	badCases := []struct {
		name string
		body map[string]any
	}{
		{
			name: "wrong source",
			body: map[string]any{"source": "manual", "revision": "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "servers": []any{}},
		},
		{
			name: "bad id",
			body: map[string]any{"source": "agents-hub", "revision": "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "servers": []any{
				map[string]any{"id": "bad id", "name": "x", "transport": "stdio", "command": "npx"},
			}},
		},
		{
			name: "stdio shell metachar",
			body: map[string]any{"source": "agents-hub", "revision": "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "servers": []any{
				map[string]any{"id": "x", "name": "x", "transport": "stdio", "command": "npx;rm"},
			}},
		},
		{
			name: "http non-loopback",
			body: map[string]any{"source": "agents-hub", "revision": "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "servers": []any{
				map[string]any{"id": "x", "name": "x", "transport": "http", "url": "http://mcp.example.com/mcp"},
			}},
		},
		{
			name: "too many servers",
			body: map[string]any{"source": "agents-hub", "revision": "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "servers": func() []any {
				out := make([]any, 0, mcpconfig.MaxServers+1)
				for i := 0; i <= mcpconfig.MaxServers; i++ {
					out = append(out, map[string]any{
						"id":   "srv-" + string(rune('a'+i%26)) + string(rune('0'+i/26)),
						"name": "x", "transport": "stdio", "command": "npx",
					})
				}
				return out
			}()},
		},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			code, body := env.post("/api/internal/integration/mcp/sync", tc.body)
			if code != http.StatusBadRequest {
				t.Fatalf("status=%d want 400 body=%s", code, body)
			}
			if got := errorCode(t, body); got != CodeInvalidMCP {
				t.Fatalf("code=%q want %q", got, CodeInvalidMCP)
			}
		})
	}

	// Previous registry state must remain intact.
	reg, _, err := mcpconfig.New(env.store).Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if reg.Revision != rev || len(reg.Servers) != 2 {
		t.Fatalf("old state was corrupted: rev=%q servers=%d", reg.Revision, len(reg.Servers))
	}

	// refresh/clear reject wrong source.
	for _, path := range []string{"/api/internal/integration/mcp/refresh", "/api/internal/integration/mcp/clear"} {
		code, body := env.post(path, map[string]any{"source": "other"})
		if code != http.StatusBadRequest || errorCode(t, body) != CodeInvalidMCP {
			t.Fatalf("%s wrong source: status=%d body=%s", path, code, body)
		}
	}
}

func TestMCPSyncRevisionChangesWithContent(t *testing.T) {
	env := newIntegrationEnv(t, nil)
	first := map[string]any{
		"source":   "agents-hub",
		"revision": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
		"servers":  validMCPServers(),
	}
	if code, body := env.post("/api/internal/integration/mcp/sync", first); code != http.StatusOK {
		t.Fatalf("first sync: %d %s", code, body)
	}
	second := map[string]any{
		"source":   "agents-hub",
		"revision": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
		"servers":  []any{validMCPServers()[0]},
	}
	code, body := env.post("/api/internal/integration/mcp/sync", second)
	if code != http.StatusOK {
		t.Fatalf("second sync: %d %s", code, body)
	}
	res := decodeMap(t, body)
	if res["unchanged"] != false || int(res["saved"].(float64)) != 1 || int(res["removed"].(float64)) != 1 {
		t.Fatalf("unexpected second sync result: %v", res)
	}
}
