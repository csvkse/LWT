package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
)

var integrationPaths = []string{
	"/api/internal/integration/status",
	"/api/internal/integration/model/apply",
	"/api/internal/integration/model/restore",
	"/api/internal/integration/mcp/sync",
	"/api/internal/integration/mcp/refresh",
	"/api/internal/integration/mcp/clear",
}

func postIntegration(t *testing.T, env *testEnv, path string, headers map[string]string, body any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, env.ts.URL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post %s: %v", path, err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func errorCodeFrom(resp map[string]any) string {
	errObj, _ := resp["error"].(map[string]any)
	code, _ := errObj["code"].(string)
	return code
}

func TestIntegrationEndpointsRequireSecretAndCaller(t *testing.T) {
	env := newTestEnv(t, envOptions{internalSecret: testInternalSecret, controlToken: testControlToken})
	badHeaders := []struct {
		name    string
		headers map[string]string
	}{
		{"no headers", nil},
		{"missing secret", map[string]string{"X-LWT-Caller-Plugin": "agents-hub"}},
		{"wrong secret", map[string]string{"X-LWT-Internal-Secret": "wrong-secret-value-0123456789", "X-LWT-Caller-Plugin": "agents-hub"}},
		{"missing caller", map[string]string{"X-LWT-Internal-Secret": testInternalSecret}},
		{"wrong caller", map[string]string{"X-LWT-Internal-Secret": testInternalSecret, "X-LWT-Caller-Plugin": "other-plugin"}},
		{"forged caller case", map[string]string{"X-LWT-Internal-Secret": testInternalSecret, "X-LWT-Caller-Plugin": "Agents-Hub"}},
		{"control token only", map[string]string{"X-Control-Token": testControlToken}},
		{"bearer control token only", map[string]string{"Authorization": "Bearer " + testControlToken}},
		{"control token plus caller header", map[string]string{"X-Control-Token": testControlToken, "X-LWT-Caller-Plugin": "agents-hub"}},
	}
	for _, path := range integrationPaths {
		for _, tc := range badHeaders {
			t.Run(path+"/"+tc.name, func(t *testing.T) {
				code, resp := postIntegration(t, env, path, tc.headers, map[string]any{})
				if code != http.StatusUnauthorized {
					t.Fatalf("status=%d want 401 body=%v", code, resp)
				}
				if got := errorCodeFrom(resp); got != "INTEROP_UNAUTHORIZED" {
					t.Fatalf("code=%q want INTEROP_UNAUTHORIZED", got)
				}
			})
		}
	}
}

func TestIntegrationStatusSucceedsWithTrustedCaller(t *testing.T) {
	env := newTestEnv(t, envOptions{internalSecret: testInternalSecret, controlToken: testControlToken})
	headers := map[string]string{
		"X-LWT-Internal-Secret": testInternalSecret,
		"X-LWT-Caller-Plugin":   "agents-hub",
	}
	code, resp := postIntegration(t, env, "/api/internal/integration/status", headers, map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("status=%d want 200 body=%v", code, resp)
	}
	if resp["ok"] != true || resp["plugin"] != "ui-assistant" {
		t.Fatalf("unexpected status payload: %v", resp)
	}
	if _, ok := resp["model"].(map[string]any); !ok {
		t.Fatalf("status missing model section: %v", resp)
	}
	if _, ok := resp["mcp"].(map[string]any); !ok {
		t.Fatalf("status missing mcp section: %v", resp)
	}

	// Existing browser-facing status remains accessible with the control token.
	req, err := http.NewRequest(http.MethodGet, env.ts.URL+"/api/status", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("X-Control-Token", testControlToken)
	browserResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("get /api/status: %v", err)
	}
	defer browserResp.Body.Close()
	if browserResp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status status=%d want 200", browserResp.StatusCode)
	}
}

func TestIntegrationRejectsWhenInternalSecretUnset(t *testing.T) {
	env := newTestEnv(t, envOptions{controlToken: testControlToken})
	headers := map[string]string{
		"X-LWT-Internal-Secret": testInternalSecret,
		"X-LWT-Caller-Plugin":   "agents-hub",
	}
	code, resp := postIntegration(t, env, "/api/internal/integration/status", headers, map[string]any{})
	if code != http.StatusUnauthorized || errorCodeFrom(resp) != "INTEROP_UNAUTHORIZED" {
		t.Fatalf("status=%d body=%v want 401 INTEROP_UNAUTHORIZED", code, resp)
	}
}

func TestIntegrationModelApplyThroughServerDoesNotEchoKey(t *testing.T) {
	env := newTestEnv(t, envOptions{internalSecret: testInternalSecret})
	headers := map[string]string{
		"X-LWT-Internal-Secret": testInternalSecret,
		"X-LWT-Caller-Plugin":   "agents-hub",
	}
	secretKey := "test-server-apply-key-0123456789"
	code, resp := postIntegration(t, env, "/api/internal/integration/model/apply", headers, map[string]any{
		"source":   "agents-hub",
		"provider": "openai-compatible",
		"baseUrl":  "https://api.example.com/v1",
		"model":    "server-model",
		"apiKey":   secretKey,
	})
	if code != http.StatusOK {
		t.Fatalf("apply status=%d want 200 body=%v", code, resp)
	}
	encoded, _ := json.Marshal(resp)
	if bytes.Contains(encoded, []byte(secretKey)) {
		t.Fatal("apply response echoed key material")
	}
	if resp["hasKey"] != true || resp["managedBy"] != "agents-hub" || resp["applied"] != true {
		t.Fatalf("unexpected apply response: %v", resp)
	}

	// Restore accepts the trusted caller and reports restored.
	code, resp = postIntegration(t, env, "/api/internal/integration/model/restore", headers, map[string]any{"source": "agents-hub"})
	if code != http.StatusOK || resp["restored"] != true {
		t.Fatalf("restore status=%d body=%v", code, resp)
	}
	// A second restore is idempotent.
	code, resp = postIntegration(t, env, "/api/internal/integration/model/restore", headers, map[string]any{"source": "agents-hub"})
	if code != http.StatusOK || resp["restored"] != false {
		t.Fatalf("second restore status=%d body=%v", code, resp)
	}
}
