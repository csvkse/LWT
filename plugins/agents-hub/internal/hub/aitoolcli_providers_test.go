package hub

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// fakeAitoolHost is a minimal AITool ServiceHost stand-in for provider
// discovery / probe / sync contract tests. It keeps state in memory only.
type fakeAitoolHost struct {
	mu            sync.Mutex
	providers     []map[string]any
	providersCode int
	providersBody string
	secretStatus  int
	secretBody    string
	secretResp    map[string]any
	putStatus     int
	putBody       string
	probeStatus   int
	probeBody     map[string]any
	probeRawBody  string
	secretPosts   []map[string]any
	providerPuts  []map[string]any
	probePosts    []map[string]any
	authHeaders   []string
	redirectTo    string
}

func newFakeAitoolHost() *fakeAitoolHost {
	return &fakeAitoolHost{
		secretStatus: http.StatusOK,
		secretResp:   map[string]any{"id": "sec-new", "scope": "provider", "version": int64(11)},
		putStatus:    http.StatusOK,
		probeStatus:  http.StatusOK,
	}
}

func (f *fakeAitoolHost) handler(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.authHeaders = append(f.authHeaders, r.Header.Get("Authorization"))
	redirectTo := f.redirectTo
	f.mu.Unlock()
	if redirectTo != "" && r.URL.Path == "/api/providers" {
		http.Redirect(w, r, redirectTo, http.StatusFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/api/providers":
		f.mu.Lock()
		code, body := f.providersCode, f.providersBody
		items := append([]map[string]any(nil), f.providers...)
		f.mu.Unlock()
		if code != 0 && code != http.StatusOK {
			w.WriteHeader(code)
			_, _ = w.Write([]byte(body))
			return
		}
		_ = json.NewEncoder(w).Encode(items)
	case r.Method == http.MethodPost && r.URL.Path == "/api/secrets":
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		f.mu.Lock()
		f.secretPosts = append(f.secretPosts, payload)
		status, body, resp := f.secretStatus, f.secretBody, f.secretResp
		f.mu.Unlock()
		if status != 0 && status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
			return
		}
		_ = json.NewEncoder(w).Encode(resp)
	case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/api/providers/"):
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		f.mu.Lock()
		f.providerPuts = append(f.providerPuts, payload)
		status, body := f.putStatus, f.putBody
		f.mu.Unlock()
		if status != 0 && status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": strings.TrimPrefix(r.URL.Path, "/api/providers/"), "baseUri": payload["baseUri"],
			"defaultModel": payload["defaultModel"], "modelsJson": payload["modelsJson"],
		})
	case r.Method == http.MethodPost && r.URL.Path == "/api/providers/probe":
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		f.mu.Lock()
		f.probePosts = append(f.probePosts, payload)
		status, raw, resp := f.probeStatus, f.probeRawBody, f.probeBody
		f.mu.Unlock()
		if status != 0 && status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(raw))
			return
		}
		_ = json.NewEncoder(w).Encode(resp)
	default:
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"errorCode":"not_found"}`))
	}
}

func (f *fakeAitoolHost) start(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(f.handler))
	t.Cleanup(srv.Close)
	return srv
}

func doRaw(t *testing.T, srv *Server, method, path string, body any) (int, string) {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("X-CloudCLI-Bridge-Token", testToken)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec.Code, rec.Body.String()
}

func configureAitoolEndpoint(t *testing.T, srv *Server, endpoint string) {
	t.Helper()
	code, body := do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	if code != http.StatusOK {
		t.Fatalf("enable writes = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPut, "/config", map[string]any{
		"aitoolEndpoint": endpoint, "allowWrites": true, "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("configure aitool endpoint = %d: %v", code, body)
	}
}

func saveLocalAitoolProvider(t *testing.T, srv *Server, id, baseURL, model, apiKey string) {
	t.Helper()
	payload := map[string]any{
		"id": id, "label": id, "kind": "openai", "type": "custom",
		"baseUrl": baseURL, "model": model, "agents": []string{"aitoolcli"},
		"apiKey": apiKey, "confirm": true,
	}
	code, body := do(t, srv, http.MethodPut, "/providers/"+id, payload)
	if code != http.StatusOK {
		t.Fatalf("save provider %s = %d: %v", id, code, body)
	}
}

func TestAitoolProvidersDiscoverParsesRefAndCatalogWithoutSecrets(t *testing.T) {
	host := newFakeAitoolHost()
	host.providers = []map[string]any{
		{
			"id": "gw", "baseUri": "https://api.example.com/v1", "defaultModel": "m1",
			"displayName": "GW", "type": "openai-compatible",
			"modelsJson":      `[{"id":"m1","name":"Model One","supportsTools":true,"contextWindowTokens":128000},{"id":"m2"},{"bad":true},{"id":""}]`,
			"apiKeyReference": map[string]any{"id": "secret-gw", "scope": "provider", "version": int64(7)},
		},
		{
			"id": "bare", "baseUri": "https://api2.example.com/v1", "defaultModel": "x",
			"apiKeyReference": map[string]any{"id": "unconfigured", "scope": "provider", "version": int64(1)},
			"modelsJson":      `not-json`,
		},
		{
			"id": "nocat", "baseUri": "https://api3.example.com/v1", "defaultModel": "default-only",
			"apiKeyReference": map[string]any{"id": "secret-nocat", "scope": "provider", "version": int64(2)},
			"modelsJson":      `[]`,
		},
	}
	server := host.start(t)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, server.URL+"/")

	code, body := do(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusOK {
		t.Fatalf("discover = %d: %v", code, body)
	}
	raw, _ := json.Marshal(body)
	for _, forbidden := range []string{"secret-gw", "secret-nocat", "apiKeyReference"} {
		if strings.Contains(string(raw), forbidden) {
			t.Fatalf("discovery leaked secret reference metadata %q: %s", forbidden, raw)
		}
	}
	items, _ := body["items"].([]any)
	if len(items) != 3 {
		t.Fatalf("items = %d: %s", len(items), raw)
	}
	first := items[0].(map[string]any)
	if first["hasSecret"] != true {
		t.Fatalf("gw hasSecret = %v", first["hasSecret"])
	}
	models, _ := first["models"].([]any)
	if len(models) != 2 {
		t.Fatalf("gw models = %#v", first["models"])
	}
	m0 := models[0].(map[string]any)
	if m0["id"] != "m1" || m0["name"] != "Model One" || m0["supportsTools"] != true || m0["contextWindowTokens"] != float64(128000) {
		t.Fatalf("model entry = %#v", m0)
	}
	if first["catalogAvailable"] != true || first["modelCount"] != float64(2) {
		t.Fatalf("catalog metadata = %#v", first)
	}
	second := items[1].(map[string]any)
	if second["hasSecret"] != false || second["catalogAvailable"] != false {
		t.Fatalf("unconfigured/malformed provider = %#v", second)
	}
	fallback, _ := second["models"].([]any)
	if len(fallback) != 1 || fallback[0].(map[string]any)["id"] != "x" {
		t.Fatalf("bare fallback models = %#v", second["models"])
	}
	third := items[2].(map[string]any)
	if third["hasSecret"] != true || third["catalogAvailable"] != false {
		t.Fatalf("nocat provider = %#v", third)
	}
	thirdModels, _ := third["models"].([]any)
	if len(thirdModels) != 1 || thirdModels[0].(map[string]any)["id"] != "default-only" {
		t.Fatalf("nocat models = %#v", third["models"])
	}
}

func TestAitoolProvidersDiscoveryRedactsTokenAndHandlesFailures(t *testing.T) {
	const tokenValue = "sk-lwt-test-remote-token-1234567890"
	t.Setenv("AITOOL_API_TOKEN", tokenValue)

	host := newFakeAitoolHost()
	host.providersCode = http.StatusUnauthorized
	host.providersBody = `{"errorCode":"unauthorized","echo":"Bearer ` + tokenValue + `"}`
	server := host.start(t)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, server.URL+"/")

	code, raw := doRaw(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusServiceUnavailable {
		t.Fatalf("unauthorized discover status = %d: %s", code, raw)
	}
	if strings.Contains(raw, tokenValue) {
		t.Fatalf("discovery echoed bearer token: %s", raw)
	}
	if !strings.Contains(raw, "AITOOL_API_TOKEN") {
		t.Fatalf("unauthorized message missing token env hint: %s", raw)
	}

	host.providersCode = http.StatusInternalServerError
	host.providersBody = `{"error":"boom ` + tokenValue + `"}`
	code, raw = doRaw(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusServiceUnavailable || strings.Contains(raw, tokenValue) {
		t.Fatalf("upstream failure = %d: %s", code, raw)
	}

	host.providersCode = 0
	host.providers = []map[string]any{}
	code, _ = do(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusOK {
		t.Fatalf("ok discover after failure = %d", code)
	}
	host.mu.Lock()
	headers := append([]string(nil), host.authHeaders...)
	host.mu.Unlock()
	if len(headers) == 0 || headers[len(headers)-1] != "Bearer "+tokenValue {
		t.Fatalf("auth headers = %#v", headers)
	}
}

func TestAitoolProvidersDiscoverRejectsPlaintextRemoteEndpoint(t *testing.T) {
	const tokenValue = "sk-lwt-test-remote-token-should-not-leak"
	t.Setenv("AITOOL_API_TOKEN", tokenValue)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, "http://service.example.com/")

	code, raw := doRaw(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusBadRequest || !strings.Contains(raw, "SERVICE_ENDPOINT_REQUIRES_HTTPS") || strings.Contains(raw, tokenValue) {
		t.Fatalf("remote http discover = %d: %s", code, raw)
	}
	code, raw = doRaw(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{"profileId": "gw"})
	if code != http.StatusBadRequest || !strings.Contains(raw, "SERVICE_ENDPOINT_REQUIRES_HTTPS") || strings.Contains(raw, tokenValue) {
		t.Fatalf("remote http probe = %d: %s", code, raw)
	}
	saveLocalAitoolProvider(t, srv, "gw", "https://api.example.com/v1", "m1", "sk-test")
	code, raw = doRaw(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "confirm": true,
	})
	if code != http.StatusBadRequest || !strings.Contains(raw, "SERVICE_ENDPOINT_REQUIRES_HTTPS") || strings.Contains(raw, tokenValue) {
		t.Fatalf("remote http sync = %d: %s", code, raw)
	}
}

func TestAitoolProvidersDiscoveryRejectsCrossHostRedirectWithToken(t *testing.T) {
	const tokenValue = "sk-lwt-test-redirect-token-1234567890"
	t.Setenv("AITOOL_API_TOKEN", tokenValue)
	other := &fakeAitoolHost{providers: []map[string]any{}}
	otherSrv := other.start(t)
	host := newFakeAitoolHost()
	host.redirectTo = otherSrv.URL + "/api/providers"
	server := host.start(t)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, server.URL+"/")

	code, raw := doRaw(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code == http.StatusOK {
		t.Fatalf("cross-host redirect unexpectedly succeeded: %s", raw)
	}
	if strings.Contains(raw, tokenValue) {
		t.Fatalf("redirect error leaked token: %s", raw)
	}
	other.mu.Lock()
	headers := append([]string(nil), other.authHeaders...)
	other.mu.Unlock()
	for _, h := range headers {
		if strings.Contains(h, tokenValue) {
			t.Fatalf("token leaked to redirected host: %q", h)
		}
	}
}

func TestAitoolProviderSyncCreatesSecretAndPushesSelectedModel(t *testing.T) {
	host := newFakeAitoolHost()
	server := host.start(t)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, server.URL+"/")
	const apiKey = "sk-proj-test-secret-key-1234567890"
	saveLocalAitoolProvider(t, srv, "gw", "https://api.example.com/v1", "m1", apiKey)

	code, raw := doRaw(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "model": "m2", "models": []string{"m1", "m2"}, "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("sync = %d: %s", code, raw)
	}
	if strings.Contains(raw, apiKey) {
		t.Fatalf("sync response leaked api key: %s", raw)
	}
	body := map[string]any{}
	_ = json.Unmarshal([]byte(raw), &body)
	if body["defaultModel"] != "m2" || body["secretUpdated"] != true || body["secretVersion"] != float64(11) {
		t.Fatalf("sync response = %s", raw)
	}
	host.mu.Lock()
	secretPosts := append([]map[string]any(nil), host.secretPosts...)
	puts := append([]map[string]any(nil), host.providerPuts...)
	host.mu.Unlock()
	if len(secretPosts) != 1 || secretPosts[0]["secret"] != apiKey || secretPosts[0]["scope"] != "provider" || secretPosts[0]["id"] != "gw" {
		t.Fatalf("secret posts = %#v", secretPosts)
	}
	if len(puts) != 1 {
		t.Fatalf("provider puts = %#v", puts)
	}
	put := puts[0]
	if put["defaultModel"] != "m2" || put["type"] != "openai-compatible" || put["baseUri"] != "https://api.example.com/v1" {
		t.Fatalf("provider put = %#v", put)
	}
	if put["secretId"] != "sec-new" || put["secretScope"] != "provider" || put["secretVersion"] != float64(11) {
		t.Fatalf("provider put secret ref = %#v", put)
	}
	modelsJSON, _ := put["modelsJson"].(string)
	for _, want := range []string{`"id":"m1"`, `"id":"m2"`} {
		if !strings.Contains(modelsJSON, want) {
			t.Fatalf("modelsJson missing %s: %s", want, modelsJSON)
		}
	}
	_, audit := do(t, srv, http.MethodGet, "/audit", nil)
	auditRaw, _ := json.Marshal(audit)
	if strings.Contains(string(auditRaw), apiKey) {
		t.Fatalf("audit leaked api key: %s", auditRaw)
	}
}

func TestAitoolProviderSyncReusesExistingServiceSecretAndCatalog(t *testing.T) {
	host := newFakeAitoolHost()
	host.providers = []map[string]any{{
		"id": "gw", "baseUri": "https://api.example.com/v1", "defaultModel": "m1",
		"apiKeyReference": map[string]any{"id": "sec-old", "scope": "provider", "version": int64(3)},
		"modelsJson":      `[{"id":"m1","name":"M1","supportsTools":true}]`,
	}}
	server := host.start(t)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, server.URL+"/")
	saveLocalAitoolProvider(t, srv, "gw", "https://api.example.com/v1", "m2", "")

	// Missing models/model should keep the existing host catalog and add the new default.
	code, raw := doRaw(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("sync reuse = %d: %s", code, raw)
	}
	if strings.Contains(raw, "sec-old") {
		t.Fatalf("sync response leaked secret id: %s", raw)
	}
	body := map[string]any{}
	_ = json.Unmarshal([]byte(raw), &body)
	if body["secretUpdated"] != false || body["defaultModel"] != "m2" || body["secretVersion"] != float64(3) {
		t.Fatalf("sync reuse response = %s", raw)
	}
	host.mu.Lock()
	secretPosts := append([]map[string]any(nil), host.secretPosts...)
	puts := append([]map[string]any(nil), host.providerPuts...)
	host.mu.Unlock()
	if len(secretPosts) != 0 {
		t.Fatalf("reuse path must not create a new secret: %#v", secretPosts)
	}
	if len(puts) != 1 || puts[0]["secretId"] != "sec-old" || puts[0]["secretVersion"] != float64(3) || puts[0]["defaultModel"] != "m2" {
		t.Fatalf("reuse put = %#v", puts)
	}
	modelsJSON, _ := puts[0]["modelsJson"].(string)
	for _, want := range []string{`"id":"m1"`, `"id":"m2"`, `"name":"M1"`} {
		if !strings.Contains(modelsJSON, want) {
			t.Fatalf("reuse modelsJson missing %s: %s", want, modelsJSON)
		}
	}
}

func TestAitoolProviderSyncNegativeCases(t *testing.T) {
	host := newFakeAitoolHost()
	server := host.start(t)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, server.URL+"/")
	saveLocalAitoolProvider(t, srv, "gw", "https://api.example.com/v1", "m1", "")

	code, body := do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{"profileId": "gw"})
	if code != http.StatusBadRequest || body["code"] != "CONFIRM_REQUIRED" {
		t.Fatalf("missing confirm = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{"profileId": "nope", "confirm": true})
	if code != http.StatusNotFound || body["code"] != "PROVIDER_NOT_FOUND" {
		t.Fatalf("unknown profile = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{"profileId": "gw", "confirm": true})
	if code != http.StatusBadRequest || body["code"] != "API_KEY_REQUIRED" {
		t.Fatalf("missing key = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "model": "bad model", "apiKey": "sk-test", "confirm": true,
	})
	if code != http.StatusBadRequest || body["code"] != "INVALID_MODEL" {
		t.Fatalf("invalid model = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "modelsJson": "[bad", "apiKey": "sk-test", "confirm": true,
	})
	if code != http.StatusBadRequest || body["code"] != "INVALID_MODELS" {
		t.Fatalf("invalid modelsJson = %d %v", code, body)
	}

	code, body = do(t, srv, http.MethodPut, "/providers/claude-gw", map[string]any{
		"id": "claude-gw", "label": "claude", "kind": "anthropic", "type": "custom",
		"baseUrl": "https://api.example.com/v1", "model": "m1", "agents": []string{"claude"}, "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save claude provider = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "claude-gw", "apiKey": "sk-test", "confirm": true,
	})
	if code != http.StatusBadRequest || body["code"] != "INVALID_PROFILE" {
		t.Fatalf("wrong target agent = %d %v", code, body)
	}

	const apiKey = "sk-proj-leak-check-secret-1234567890"
	host.secretStatus = http.StatusInternalServerError
	host.secretBody = `{"error":"rejected ` + apiKey + `"}`
	code, raw := doRaw(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "apiKey": apiKey, "confirm": true,
	})
	if code != http.StatusBadGateway || !strings.Contains(raw, "AITOOL_SECRET_FAILED") || strings.Contains(raw, apiKey) {
		t.Fatalf("secret failure = %d: %s", code, raw)
	}
	_, audit := do(t, srv, http.MethodGet, "/audit", nil)
	auditRaw, _ := json.Marshal(audit)
	if strings.Contains(string(auditRaw), apiKey) {
		t.Fatalf("audit leaked api key after failure: %s", auditRaw)
	}

	host.secretStatus = http.StatusOK
	host.putStatus = http.StatusConflict
	host.putBody = `{"error":"conflict ` + apiKey + `"}`
	code, raw = doRaw(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "apiKey": apiKey, "confirm": true,
	})
	if code != http.StatusBadGateway || !strings.Contains(raw, "AITOOL_PROVIDER_FAILED") || strings.Contains(raw, apiKey) {
		t.Fatalf("provider failure = %d: %s", code, raw)
	}

	code, body = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": false, "confirm": true})
	if code != http.StatusOK {
		t.Fatalf("disable writes = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "apiKey": apiKey, "confirm": true,
	})
	if code != http.StatusForbidden || body["code"] != "READ_ONLY" {
		t.Fatalf("read-only sync = %d %v", code, body)
	}
}

func TestAitoolProviderProbeNormalizesCatalogAndErrors(t *testing.T) {
	host := newFakeAitoolHost()
	host.probeBody = map[string]any{
		"connected": true, "modelCatalogAvailable": true, "selectedModelListed": false,
		"modelCount": 2, "message": "连接正常，但当前模型未出现在平台目录中。",
		"modelIds": []string{"m1", "m2"}, "capabilities": []string{"tools"}, "profileName": "GW",
	}
	server := host.start(t)
	srv, _ := newTestServer(t)
	configureAitoolEndpoint(t, srv, server.URL+"/")

	code, body := do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{"profileId": "gw"})
	if code != http.StatusOK {
		t.Fatalf("probe = %d: %v", code, body)
	}
	if body["ok"] != true || body["profileId"] != "gw" || body["modelCount"] != float64(2) ||
		body["selectedModelListed"] != false || body["modelCatalogAvailable"] != true {
		t.Fatalf("probe body = %v", body)
	}
	models, _ := body["models"].([]any)
	if len(models) != 2 || models[0].(map[string]any)["id"] != "m1" || models[1].(map[string]any)["name"] != "m2" {
		t.Fatalf("probe models = %#v", body["models"])
	}
	host.mu.Lock()
	probePosts := append([]map[string]any(nil), host.probePosts...)
	host.mu.Unlock()
	if len(probePosts) != 1 || probePosts[0]["profileId"] != "gw" {
		t.Fatalf("probe request payload = %#v", probePosts)
	}

	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{})
	if code != http.StatusBadRequest || body["code"] != "PROFILE_ID_REQUIRED" {
		t.Fatalf("probe without profile = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{"profileId": "../gw"})
	if code != http.StatusBadRequest || body["code"] != "INVALID_PROFILE_ID" {
		t.Fatalf("probe bad profile = %d %v", code, body)
	}

	host.probeStatus = http.StatusNotFound
	host.probeRawBody = `{"errorCode":"provider_profile_not_found"}`
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{"profileId": "gw"})
	if code != http.StatusNotFound || body["code"] != "PROVIDER_NOT_FOUND" {
		t.Fatalf("probe not found = %d %v", code, body)
	}
	host.probeStatus = http.StatusBadRequest
	host.probeRawBody = `{"errorCode":"provider_api_key_not_available"}`
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{"profileId": "gw"})
	if code != http.StatusBadRequest || body["code"] != "API_KEY_NOT_AVAILABLE" {
		t.Fatalf("probe missing key = %d %v", code, body)
	}
	host.probeStatus = http.StatusInternalServerError
	host.probeRawBody = `{"errorCode":"boom"}`
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{"profileId": "gw"})
	if code != http.StatusBadGateway || body["code"] != "AITOOL_PROBE_FAILED" {
		t.Fatalf("probe upstream failure = %d %v", code, body)
	}
}
