package hub_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/ai-gateway/internal/auth"
	"linuxwebtool.local/ai-gateway/internal/breaker"
	"linuxwebtool.local/ai-gateway/internal/hub"
	"linuxwebtool.local/ai-gateway/internal/proxy"
	"linuxwebtool.local/ai-gateway/internal/store"
)

const testInternalSecret = "internal-secret-for-tests"

type testEnv struct {
	t        *testing.T
	dir      string
	store    *store.Store
	breaker  *breaker.Breaker
	proxy    *proxy.Proxy
	hub      *hub.Hub
	server   *httptest.Server
	adminTok string
	secret   string
}

func newTestEnv(t *testing.T, threshold int) *testEnv {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Load(dir, "admin-token-for-tests")
	if err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	br := breaker.New(threshold, 30*time.Second)
	px := proxy.New(st, br)
	h := &hub.Hub{
		Store:          st,
		Breaker:        br,
		Version:        "test",
		Listen:         "127.0.0.1:0",
		InternalSecret: testInternalSecret,
		UI:             []byte("<!doctype html><title>lwt</title>"),
		StartedAt:      time.Now(),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", h.ServeHTTP)
	mux.Handle("/api", h)
	mux.Handle("/api/", h)
	mux.Handle("/_control", h)
	mux.Handle("/_control/", h)
	mux.Handle("/models", px)
	mux.Handle("/models/", px)
	mux.Handle("/v1/", px)
	mux.Handle("/v1beta/", px)
	mux.Handle("/", h)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &testEnv{t: t, dir: dir, store: st, breaker: br, proxy: px, hub: h, server: srv, adminTok: st.AdminToken(), secret: testInternalSecret}
}

func decodeMap(t *testing.T, b []byte) map[string]any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		t.Fatalf("invalid JSON %s: %v", b, err)
	}
	return m
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func asSlice(v any) []any {
	s, _ := v.([]any)
	return s
}

func asString(v any) string {
	s, _ := v.(string)
	return s
}

func asInt(v any) int {
	switch n := v.(type) {
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	case float64:
		return int(n)
	case int:
		return n
	}
	return 0
}

func asBool(v any) bool {
	b, _ := v.(bool)
	return b
}

func (e *testEnv) control(method, path string, body any, secret string) (*http.Response, []byte) {
	e.t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal control body: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.server.URL+path, rdr)
	if err != nil {
		e.t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if secret != "" {
		req.Header.Set("X-LWT-Internal-Secret", secret)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatalf("read %s %s: %v", method, path, err)
	}
	return resp, data
}

func (e *testEnv) controlOK(method, path string, body any) (map[string]any, []byte) {
	e.t.Helper()
	resp, data := e.control(method, path, body, e.secret)
	if resp.StatusCode != http.StatusOK {
		e.t.Fatalf("%s %s: status %d body %s", method, path, resp.StatusCode, data)
	}
	return decodeMap(e.t, data), data
}

func (e *testEnv) createChannel(id, upstreamProtocol, baseURL, authStyle, apiKey string) map[string]any {
	e.t.Helper()
	payload := map[string]any{
		"id":                id,
		"name":              id,
		"upstreamProtocol":  upstreamProtocol,
		"baseUrl":           baseURL,
		"authStyle":         authStyle,
		"confirm":           true,
		"allowInsecureHttp": true,
		"allowPrivate":      true,
	}
	if apiKey != "" {
		payload["apiKey"] = apiKey
	}
	resp, data := e.controlOK(http.MethodPost, "/api/channels", payload)
	ch := asMap(resp["channel"])
	if ch == nil {
		e.t.Fatalf("channel response missing: %s", data)
	}
	return ch
}

func (e *testEnv) createAlias(alias string, targets ...map[string]any) {
	e.t.Helper()
	e.controlOK(http.MethodPost, "/api/aliases", map[string]any{
		"alias":   alias,
		"confirm": true,
		"targets": targets,
	})
}

func target(channelID, upstreamModel string, priority int) map[string]any {
	return map[string]any{"channelId": channelID, "upstreamModel": upstreamModel, "priority": priority}
}

func (e *testEnv) createClient(name string, rpm int) (id, key string) {
	e.t.Helper()
	resp, _ := e.controlOK(http.MethodPost, "/api/clients", map[string]any{
		"name":         name,
		"confirm":      true,
		"rateLimitRpm": rpm,
	})
	id = asString(resp["id"])
	key = asString(resp["apiKey"])
	if id == "" || key == "" {
		e.t.Fatalf("createClient response missing id/apiKey: %v", resp)
	}
	return id, key
}

func (e *testEnv) enableDataPlane() {
	e.t.Helper()
	e.controlOK(http.MethodPut, "/api/settings", map[string]any{
		"confirm":          true,
		"dataPlaneEnabled": true,
	})
}

func (e *testEnv) dataPlane(method, path, key string, body any) (*http.Response, []byte) {
	e.t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal data plane body: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.server.URL+path, rdr)
	if err != nil {
		e.t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatalf("read %s %s: %v", method, path, err)
	}
	return resp, data
}

func (e *testEnv) logs() []any {
	e.t.Helper()
	data, _ := e.controlOK(http.MethodGet, "/api/logs?limit=20", nil)
	return asSlice(data["logs"])
}

func TestHubControlAuthAndDefaults(t *testing.T) {
	env := newTestEnv(t, 3)

	resp, body := env.control(http.MethodGet, "/health", nil, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/health status = %d, body %s", resp.StatusCode, body)
	}
	health := decodeMap(t, body)
	if !asBool(health["ok"]) || asBool(health["dataPlaneEnabled"]) || asString(health["version"]) != "test" {
		t.Fatalf("health payload mismatch: %v", health)
	}
	if asInt(health["snapshotVersion"]) != 1 {
		t.Fatalf("snapshotVersion = %v, want 1", health["snapshotVersion"])
	}
	if resp, body := env.control(http.MethodPost, "/health", nil, ""); resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST /health status = %d body %s", resp.StatusCode, body)
	}

	for _, secret := range []string{"", "wrong-secret"} {
		resp, body := env.control(http.MethodGet, "/api/status", nil, secret)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("status without valid secret = %d, want 401", resp.StatusCode)
		}
		m := decodeMap(t, body)
		if asString(asMap(m["error"])["code"]) != "unauthorized" {
			t.Fatalf("unauthorized error body = %s", body)
		}
	}

	status, _ := env.controlOK(http.MethodGet, "/api/status", nil)
	if !asBool(status["ok"]) || asBool(status["dataPlaneEnabled"]) {
		t.Fatalf("status payload mismatch: %v", status)
	}
	if _, body := env.control(http.MethodGet, "/_control/api/status", nil, env.secret); !bytes.Contains(body, []byte(`"ok":true`)) {
		t.Fatalf("/_control alias failed: %s", body)
	}

	req, err := http.NewRequest(http.MethodGet, env.server.URL+"/api/status", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+env.adminTok)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("admin bearer request: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin bearer status = %d, want 200", resp.StatusCode)
	}

	resp, body = env.control(http.MethodGet, "/", nil, "")
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/html") || !strings.Contains(string(body), "lwt") {
		t.Fatalf("static root unexpected: status=%d ct=%q body=%s", resp.StatusCode, resp.Header.Get("Content-Type"), body)
	}
	if resp, _ := env.control(http.MethodGet, "/nope", nil, ""); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown static path status = %d, want 404", resp.StatusCode)
	}

	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/v1/chat/completions", map[string]any{"model": "x", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}},
		{http.MethodGet, "/v1/models", nil},
	} {
		resp, body := env.dataPlane(tc.method, tc.path, "", tc.body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("%s %s with data plane disabled = %d, want 404", tc.method, tc.path, resp.StatusCode)
		}
		m := decodeMap(t, body)
		if asString(asMap(m["error"])["code"]) != "gateway_disabled" {
			t.Fatalf("disabled data plane error = %s", body)
		}
	}
}

func TestHubChannelKeyNeverEchoed(t *testing.T) {
	env := newTestEnv(t, 3)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"up-model","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer upstream.Close()

	channelKey := "sk-proj-channel-secret-1234567890"
	created := env.createChannel("ch_secret", "openai_chat", upstream.URL, "bearer", channelKey)
	if !asBool(created["hasKey"]) {
		t.Fatalf("hasKey = %v, want true", created["hasKey"])
	}
	if _, exists := created["apiKey"]; exists {
		t.Fatalf("channel view exposes apiKey field: %v", created)
	}
	if strings.Contains(stringify(t, created), channelKey) {
		t.Fatalf("channel create response leaked plaintext key")
	}
	_, listBody := env.controlOK(http.MethodGet, "/api/channels", nil)
	if strings.Contains(string(listBody), channelKey) {
		t.Fatalf("channel list leaked plaintext key")
	}
	_, itemBody := env.controlOK(http.MethodGet, "/api/channels/ch_secret", nil)
	if strings.Contains(string(itemBody), channelKey) {
		t.Fatalf("channel item leaked plaintext key")
	}
	_, rawCreate := env.controlOK(http.MethodPost, "/api/channels", map[string]any{
		"id": "ch_secret2", "name": "ch_secret2", "upstreamProtocol": "openai_chat", "baseUrl": upstream.URL,
		"authStyle": "bearer", "apiKey": "sk-proj-second-secret-1234567890", "confirm": true,
		"allowInsecureHttp": true, "allowPrivate": true,
	})
	if strings.Contains(string(rawCreate), "sk-proj-second-secret-1234567890") {
		t.Fatalf("second channel create leaked plaintext key")
	}

	env.createAlias("secret-alias", target("ch_secret", "up-model", 1))
	_, clientKey := env.createClient("secret-client", 0)
	env.enableDataPlane()
	resp, body := env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, map[string]any{
		"model":    "secret-alias",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("data plane status = %d body %s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), channelKey) || strings.Contains(string(body), clientKey) {
		t.Fatalf("data plane response leaked a key")
	}
	_, logsBody := env.controlOK(http.MethodGet, "/api/logs?limit=20", nil)
	if strings.Contains(string(logsBody), channelKey) || strings.Contains(string(logsBody), clientKey) {
		t.Fatalf("logs leaked a key")
	}
	_, auditBody := env.controlOK(http.MethodGet, "/api/audit?limit=20", nil)
	if strings.Contains(string(auditBody), channelKey) || strings.Contains(string(auditBody), clientKey) {
		t.Fatalf("audit leaked a key")
	}
	_, statusBody := env.controlOK(http.MethodGet, "/api/status", nil)
	if strings.Contains(string(statusBody), channelKey) || strings.Contains(string(statusBody), clientKey) {
		t.Fatalf("status leaked a key")
	}

	if err := filepath.WalkDir(env.dir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if bytes.Contains(data, []byte(channelKey)) || bytes.Contains(data, []byte(clientKey)) {
			t.Fatalf("plaintext key stored in %s", d.Name())
		}
		return nil
	}); err != nil {
		t.Fatalf("walk state dir: %v", err)
	}

	updated := env.createChannel("ch_secret", "openai_chat", upstream.URL, "bearer", "")
	if !asBool(updated["hasKey"]) {
		t.Fatalf("updating channel without apiKey dropped existing key")
	}
	_, rawClear := env.controlOK(http.MethodPost, "/api/channels", map[string]any{
		"id": "ch_secret", "name": "ch_secret", "upstreamProtocol": "openai_chat", "baseUrl": upstream.URL,
		"authStyle": "bearer", "clearKey": true, "confirm": true, "allowInsecureHttp": true, "allowPrivate": true,
	})
	cleared := asMap(decodeMap(t, rawClear)["channel"])
	if asBool(cleared["hasKey"]) {
		t.Fatalf("clearKey did not clear channel key")
	}
}

func stringify(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return string(b)
}

func TestHubClientKeyHashAndRevocation(t *testing.T) {
	env := newTestEnv(t, 3)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"up-model","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer upstream.Close()
	env.createChannel("ch_client", "openai_chat", upstream.URL, "bearer", "sk-upstream-key-1234567890")
	env.createAlias("client-alias", target("ch_client", "up-model", 1))

	createResp, _ := env.controlOK(http.MethodPost, "/api/clients", map[string]any{"name": "client-one", "confirm": true})
	id := asString(createResp["id"])
	clientKey := asString(createResp["apiKey"])
	if !strings.HasPrefix(clientKey, auth.ClientKeyPrefix) {
		t.Fatalf("client key prefix mismatch: %q", clientKey)
	}
	if asString(createResp["warning"]) == "" {
		t.Fatalf("missing one-time warning")
	}
	clientView := asMap(createResp["client"])
	if _, exists := clientView["keyHash"]; exists {
		t.Fatalf("client view exposes keyHash")
	}
	_, rawCreate := env.controlOK(http.MethodPost, "/api/clients", map[string]any{"name": "client-two", "confirm": true})
	secondKey := asString(decodeMap(t, rawCreate)["apiKey"])
	secondHash := auth.HashClientKey(secondKey)

	stored := env.store.Snapshot().Clients[id]
	if stored.KeyHash != auth.HashClientKey(clientKey) || !auth.MatchClientKey(clientKey, stored.KeyHash) {
		t.Fatalf("stored key hash mismatch")
	}
	if auth.MatchClientKey("lwt_gw_wrong", stored.KeyHash) {
		t.Fatalf("wrong key matched hash")
	}
	clientsFile, err := os.ReadFile(filepath.Join(env.dir, "clients.json"))
	if err != nil {
		t.Fatalf("read clients.json: %v", err)
	}
	if !bytes.Contains(clientsFile, []byte(stored.KeyHash)) || bytes.Contains(clientsFile, []byte(clientKey)) {
		t.Fatalf("clients.json hash/plaintext state mismatch")
	}
	if bytes.Contains(clientsFile, []byte(secondKey)) || !bytes.Contains(clientsFile, []byte(secondHash)) {
		t.Fatalf("second client plaintext/hash state mismatch")
	}

	env.enableDataPlane()
	body := map[string]any{"model": "client-alias", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}
	for _, key := range []string{"", "lwt_gw_invalid"} {
		resp, raw := env.dataPlane(http.MethodPost, "/v1/chat/completions", key, body)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("key %q status = %d, want 401", key, resp.StatusCode)
		}
		if code := asString(asMap(decodeMap(t, raw)["error"])["code"]); code != "client_key_invalid" {
			t.Fatalf("invalid key error code = %q", code)
		}
	}
	resp, raw := env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid key status = %d body %s", resp.StatusCode, raw)
	}

	env.controlOK(http.MethodDelete, "/api/clients/"+id, nil)
	if !strings.HasPrefix(env.store.Snapshot().Clients[id].Status, "revoked") {
		t.Fatalf("client status not revoked")
	}
	_, clientsBody := env.controlOK(http.MethodGet, "/api/clients", nil)
	if strings.Contains(string(clientsBody), clientKey) || strings.Contains(string(clientsBody), secondKey) {
		t.Fatalf("client list leaked plaintext key")
	}
	resp, raw = env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, body)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked key status = %d, want 401", resp.StatusCode)
	}
	if code := asString(asMap(decodeMap(t, raw)["error"])["code"]); code != "client_key_revoked" {
		t.Fatalf("revoked key error code = %q", code)
	}
}

func TestHubModelsRateLimitSingleCount(t *testing.T) {
	env := newTestEnv(t, 3)
	_, clientKey := env.createClient("limited", 1)
	env.enableDataPlane()

	resp, body := env.dataPlane(http.MethodGet, "/v1/models", clientKey, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first /v1/models status = %d body %s (rate limit likely double-counted)", resp.StatusCode, body)
	}
	resp, body = env.dataPlane(http.MethodGet, "/v1/models", clientKey, nil)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second /v1/models status = %d body %s, want 429", resp.StatusCode, body)
	}
	if code := asString(asMap(decodeMap(t, body)["error"])["code"]); code != "rate_limited" {
		t.Fatalf("rate limit error code = %q", code)
	}
}

type capturedRequest struct {
	Path   string
	Auth   string
	APIKey string
	Ver    string
	Body   string
}

func captureUpstream(t *testing.T, status int, contentType string, response []byte, ch chan<- capturedRequest) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		select {
		case ch <- capturedRequest{
			Path:   r.URL.Path,
			Auth:   r.Header.Get("Authorization"),
			APIKey: r.Header.Get("x-api-key"),
			Ver:    r.Header.Get("anthropic-version"),
			Body:   string(raw),
		}:
		default:
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.Header().Set("X-Unknown-Upstream", "drop-me")
		w.WriteHeader(status)
		_, _ = w.Write(response)
	}))
}

func TestHubSameProtocolForwardingAndPassthrough(t *testing.T) {
	env := newTestEnv(t, 3)
	rawResponse := []byte(`{"id":"chatcmpl-up","object":"chat.completion","created":1,"model":"up-model","choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5},"unknown_response_field":{"keep":true}}`)
	captured := make(chan capturedRequest, 4)
	upstream := captureUpstream(t, http.StatusOK, "application/json", rawResponse, captured)
	defer upstream.Close()

	channelKey := "sk-upstream-key-1234567890"
	env.createChannel("ch_openai", "openai_chat", upstream.URL, "bearer", channelKey)
	env.createAlias("chat-alias", target("ch_openai", "upstream-model", 1))
	_, clientKey := env.createClient("openai-client", 0)
	env.enableDataPlane()

	requestBody := map[string]any{
		"model":             "chat-alias",
		"messages":          []any{map[string]any{"role": "user", "content": "hi"}},
		"temperature":       0.25,
		"custom_keep_field": map[string]any{"x": 1},
	}
	resp, body := env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, requestBody)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("data plane status = %d body %s", resp.StatusCode, body)
	}
	if !bytes.Equal(body, rawResponse) {
		t.Fatalf("same-protocol response bytes changed:\n got %s\nwant %s", body, rawResponse)
	}
	if resp.Header.Get("X-Request-Id") == "" {
		t.Fatalf("missing X-Request-Id header")
	}
	if resp.Header.Get("X-Unknown-Upstream") != "" {
		t.Fatalf("unknown upstream header was copied: %q", resp.Header.Get("X-Unknown-Upstream"))
	}

	got := <-captured
	if got.Path != "/v1/chat/completions" {
		t.Fatalf("upstream path = %q", got.Path)
	}
	if got.Auth != "Bearer "+channelKey {
		t.Fatalf("upstream Authorization = %q", got.Auth)
	}
	upBody := decodeMap(t, []byte(got.Body))
	if asString(upBody["model"]) != "upstream-model" {
		t.Fatalf("upstream model = %v, want upstream-model", upBody["model"])
	}
	if asMap(upBody["custom_keep_field"]) == nil {
		t.Fatalf("unknown request field dropped: %s", got.Body)
	}
	if score, ok := upBody["temperature"].(json.Number); !ok || score.String() != "0.25" {
		t.Fatalf("temperature not preserved: %v", upBody["temperature"])
	}

	logs := env.logs()
	if len(logs) != 1 {
		t.Fatalf("logs len = %d, want 1", len(logs))
	}
	entry := asMap(logs[0])
	if asString(entry["channelId"]) != "ch_openai" || asString(entry["alias"]) != "chat-alias" || asString(entry["upstreamModel"]) != "upstream-model" {
		t.Fatalf("log route fields mismatch: %v", entry)
	}
	if asString(entry["ingressProtocol"]) != "openai_chat" || asString(entry["upstreamProtocol"]) != "openai_chat" {
		t.Fatalf("log protocol fields mismatch: %v", entry)
	}
	if asInt(entry["httpStatus"]) != 200 || asInt(entry["promptTokens"]) != 3 || asInt(entry["completionTokens"]) != 2 || asInt(entry["totalTokens"]) != 5 {
		t.Fatalf("log status/usage mismatch: %v", entry)
	}
}

func TestHubCrossProtocolOpenAIToAnthropic(t *testing.T) {
	env := newTestEnv(t, 3)
	anthropicResponse := []byte(`{"id":"msg_up","type":"message","role":"assistant","model":"claude-up","content":[{"type":"text","text":"hi there"},{"type":"tool_use","id":"toolu_1","name":"lookup","input":{"q":"x"}}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":5}}`)
	captured := make(chan capturedRequest, 4)
	upstream := captureUpstream(t, http.StatusOK, "application/json", anthropicResponse, captured)
	defer upstream.Close()

	channelKey := "sk-ant-upstream-key-1234567890"
	env.createChannel("ch_anthropic", "anthropic_messages", upstream.URL, "x-api-key", channelKey)
	env.createAlias("claude-alias", target("ch_anthropic", "claude-up", 1))
	_, clientKey := env.createClient("cross-client", 0)
	env.enableDataPlane()

	resp, body := env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, map[string]any{
		"model":      "claude-alias",
		"max_tokens": 100,
		"messages": []any{
			map[string]any{"role": "system", "content": "be nice"},
			map[string]any{"role": "user", "content": "hello"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("data plane status = %d body %s", resp.StatusCode, body)
	}
	got := <-captured
	if got.Path != "/v1/messages" {
		t.Fatalf("anthropic upstream path = %q", got.Path)
	}
	if got.APIKey != channelKey || got.Auth != "" {
		t.Fatalf("anthropic auth headers mismatch: x-api-key=%q authorization=%q", got.APIKey, got.Auth)
	}
	if got.Ver != "2023-06-01" {
		t.Fatalf("anthropic-version = %q, want 2023-06-01", got.Ver)
	}
	upBody := decodeMap(t, []byte(got.Body))
	if asString(upBody["model"]) != "claude-up" || asInt(upBody["max_tokens"]) != 100 || asString(upBody["system"]) != "be nice" {
		t.Fatalf("anthropic request body mismatch: %s", got.Body)
	}
	upMsgs := asSlice(upBody["messages"])
	if len(upMsgs) != 1 {
		t.Fatalf("anthropic messages = %v", upMsgs)
	}
	blocks := asSlice(asMap(upMsgs[0])["content"])
	if len(blocks) != 1 || asString(asMap(blocks[0])["text"]) != "hello" {
		t.Fatalf("anthropic user content mismatch: %v", blocks)
	}

	out := decodeMap(t, body)
	choices := asSlice(out["choices"])
	if len(choices) != 1 {
		t.Fatalf("openai choices = %v", out["choices"])
	}
	choice := asMap(choices[0])
	if asString(choice["finish_reason"]) != "tool_calls" {
		t.Fatalf("finish_reason = %v, want tool_calls", choice["finish_reason"])
	}
	msg := asMap(choice["message"])
	if asString(msg["content"]) != "hi there" {
		t.Fatalf("openai content = %v", msg["content"])
	}
	toolCalls := asSlice(msg["tool_calls"])
	if len(toolCalls) != 1 {
		t.Fatalf("openai tool_calls = %v", msg["tool_calls"])
	}
	tc := asMap(toolCalls[0])
	fn := asMap(tc["function"])
	args := decodeMap(t, []byte(asString(fn["arguments"])))
	if asString(tc["id"]) != "toolu_1" || asString(fn["name"]) != "lookup" || asString(args["q"]) != "x" {
		t.Fatalf("openai tool call mismatch: %v", tc)
	}
	usage := asMap(out["usage"])
	if asInt(usage["prompt_tokens"]) != 10 || asInt(usage["completion_tokens"]) != 5 || asInt(usage["total_tokens"]) != 15 {
		t.Fatalf("openai usage mismatch: %v", usage)
	}

	logs := env.logs()
	if len(logs) != 1 {
		t.Fatalf("logs len = %d", len(logs))
	}
	entry := asMap(logs[0])
	if asString(entry["ingressProtocol"]) != "openai_chat" || asString(entry["upstreamProtocol"]) != "anthropic_messages" || asString(entry["channelId"]) != "ch_anthropic" {
		t.Fatalf("cross-protocol log mismatch: %v", entry)
	}
}

func TestHubCrossProtocolAnthropicToOpenAI(t *testing.T) {
	env := newTestEnv(t, 3)
	openaiResponse := []byte(`{"id":"chatcmpl-up","object":"chat.completion","created":1,"model":"gpt-up","choices":[{"index":0,"message":{"role":"assistant","content":"world"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}`)
	captured := make(chan capturedRequest, 4)
	upstream := captureUpstream(t, http.StatusOK, "application/json", openaiResponse, captured)
	defer upstream.Close()

	env.createChannel("ch_openai", "openai_chat", upstream.URL, "bearer", "sk-openai-upstream-key-1234567890")
	env.createAlias("gpt-alias", target("ch_openai", "gpt-up", 1))
	_, clientKey := env.createClient("anthropic-client", 0)
	env.enableDataPlane()

	payload, err := json.Marshal(map[string]any{
		"model":      "gpt-alias",
		"max_tokens": 200,
		"system":     "sys",
		"messages":   []any{map[string]any{"role": "user", "content": "hello"}},
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, env.server.URL+"/v1/messages", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-api-key", clientKey)
	req.Header.Set("anthropic-version", "2023-06-01")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("anthropic ingress request: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d body %s", resp.StatusCode, body)
	}

	got := <-captured
	if got.Path != "/v1/chat/completions" || got.Auth != "Bearer sk-openai-upstream-key-1234567890" {
		t.Fatalf("openai upstream request mismatch: %+v", got)
	}
	upBody := decodeMap(t, []byte(got.Body))
	if asString(upBody["model"]) != "gpt-up" || asInt(upBody["max_tokens"]) != 200 {
		t.Fatalf("openai upstream body mismatch: %s", got.Body)
	}
	msgs := asSlice(upBody["messages"])
	if len(msgs) != 2 || asString(asMap(msgs[0])["role"]) != "system" || asString(asMap(msgs[0])["content"]) != "sys" {
		t.Fatalf("openai upstream messages mismatch: %v", msgs)
	}
	if asString(asMap(msgs[1])["content"]) != "hello" {
		t.Fatalf("openai upstream user message mismatch: %v", msgs[1])
	}

	out := decodeMap(t, body)
	if asString(out["type"]) != "message" || asString(out["role"]) != "assistant" || asString(out["model"]) != "gpt-alias" {
		t.Fatalf("anthropic response envelope mismatch: %v", out)
	}
	if asString(out["stop_reason"]) != "end_turn" {
		t.Fatalf("anthropic stop_reason = %v", out["stop_reason"])
	}
	content := asSlice(out["content"])
	if len(content) != 1 || asString(asMap(content[0])["type"]) != "text" || asString(asMap(content[0])["text"]) != "world" {
		t.Fatalf("anthropic response content mismatch: %v", content)
	}
	usage := asMap(out["usage"])
	if asInt(usage["input_tokens"]) != 7 || asInt(usage["output_tokens"]) != 3 {
		t.Fatalf("anthropic response usage mismatch: %v", usage)
	}
}

func TestHubStreamingNonBuffered(t *testing.T) {
	env := newTestEnv(t, 3)
	release := make(chan struct{})
	var once sync.Once
	releaseUpstream := func() { once.Do(func() { close(release) }) }
	t.Cleanup(releaseUpstream)

	chunk1 := `data: {"id":"chatcmpl-stream","object":"chat.completion.chunk","created":1,"model":"up-model","choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}` + "\n\n"
	chunk2 := `data: {"id":"chatcmpl-stream","object":"chat.completion.chunk","created":1,"model":"up-model","choices":[{"index":0,"delta":{"content":" second"},"finish_reason":"stop"}]}` + "\n\n"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		obj := decodeMap(t, raw)
		if !asBool(obj["stream"]) {
			t.Errorf("upstream request stream flag false: %s", raw)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, chunk1)
		if flusher != nil {
			flusher.Flush()
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, chunk2)
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	t.Cleanup(upstream.Close)

	env.createChannel("ch_stream", "openai_chat", upstream.URL, "bearer", "sk-stream-upstream-1234567890")
	env.createAlias("stream-alias", target("ch_stream", "up-model", 1))
	_, clientKey := env.createClient("stream-client", 0)
	env.enableDataPlane()

	payload, _ := json.Marshal(map[string]any{
		"model":    "stream-alias",
		"stream":   true,
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	})
	req, err := http.NewRequest(http.MethodPost, env.server.URL+"/v1/chat/completions", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+clientKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stream status = %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("stream content-type = %q", ct)
	}
	if resp.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("X-Accel-Buffering = %q, want no", resp.Header.Get("X-Accel-Buffering"))
	}

	reader := bufio.NewReader(resp.Body)
	firstLineCh := make(chan string, 1)
	firstErrCh := make(chan error, 1)
	go func() {
		line, rerr := reader.ReadString('\n')
		if rerr != nil {
			firstErrCh <- rerr
			return
		}
		firstLineCh <- line
	}()
	select {
	case line := <-firstLineCh:
		if !strings.Contains(line, "first") {
			t.Fatalf("first streamed line = %q", line)
		}
	case err := <-firstErrCh:
		t.Fatalf("first streamed read error: %v", err)
	case <-time.After(3 * time.Second):
		releaseUpstream()
		t.Fatalf("first chunk was not flushed before upstream completed (stream buffered)")
	}
	releaseUpstream()
	rest, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("read rest of stream: %v", err)
	}
	if !strings.Contains(string(rest), " second") || !strings.Contains(string(rest), "[DONE]") {
		t.Fatalf("stream tail mismatch: %q", rest)
	}

	logs := env.logs()
	if len(logs) != 1 {
		t.Fatalf("logs len = %d", len(logs))
	}
	entry := asMap(logs[0])
	if !asBool(entry["stream"]) || asInt(entry["httpStatus"]) != 200 || asInt(entry["bytesOut"]) <= 0 || asInt(entry["ttfbMs"]) < 0 {
		t.Fatalf("stream log mismatch: %v", entry)
	}
}

func TestHubCrossProtocolStreaming(t *testing.T) {
	env := newTestEnv(t, 3)
	var capturedBody atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		capturedBody.Store(string(raw))
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		frames := []string{
			"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_s\",\"model\":\"claude-up\",\"usage\":{\"input_tokens\":5,\"output_tokens\":0}}}\n\n",
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hel\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"lo\"}}\n\n",
			"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"lookup\",\"input\":{}}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"q\\\":\\\"x\\\"}\"}}\n\n",
			"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
			"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":4}}\n\n",
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
		}
		for _, f := range frames {
			_, _ = io.WriteString(w, f)
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer upstream.Close()

	env.createChannel("ch_anthropic_stream", "anthropic_messages", upstream.URL, "x-api-key", "sk-ant-stream-key-1234567890")
	env.createAlias("stream-claude", target("ch_anthropic_stream", "claude-up", 1))
	_, clientKey := env.createClient("stream-cross-client", 0)
	env.enableDataPlane()

	resp, body := env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, map[string]any{
		"model":          "stream-claude",
		"stream":         true,
		"stream_options": map[string]any{"include_usage": true},
		"messages":       []any{map[string]any{"role": "user", "content": "hi"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cross stream status = %d body %s", resp.StatusCode, body)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("cross stream content-type = %q", ct)
	}
	if got, _ := capturedBody.Load().(string); got != "" {
		upBody := decodeMap(t, []byte(got))
		if asString(upBody["model"]) != "claude-up" || !asBool(upBody["stream"]) {
			t.Fatalf("anthropic stream upstream body mismatch: %s", got)
		}
	} else {
		t.Fatalf("upstream did not receive a request")
	}

	var content strings.Builder
	var toolArgs strings.Builder
	var finishReason string
	var streamUsage map[string]any
	doneSeen := false
	for _, line := range strings.Split(string(body), "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		payload := strings.TrimPrefix(line, "data: ")
		if strings.TrimSpace(payload) == "[DONE]" {
			doneSeen = true
			continue
		}
		obj := decodeMap(t, []byte(payload))
		if u := asMap(obj["usage"]); u != nil {
			streamUsage = u
		}
		choices := asSlice(obj["choices"])
		if len(choices) == 0 {
			continue
		}
		ch := asMap(choices[0])
		if fr, ok := ch["finish_reason"].(string); ok && fr != "" {
			finishReason = fr
		}
		delta := asMap(ch["delta"])
		if s, ok := delta["content"].(string); ok {
			content.WriteString(s)
		}
		for _, tcRaw := range asSlice(delta["tool_calls"]) {
			tc := asMap(tcRaw)
			if fn := asMap(tc["function"]); fn != nil {
				if args := asString(fn["arguments"]); args != "" {
					toolArgs.WriteString(args)
				}
			}
		}
	}
	if content.String() != "Hello" {
		t.Fatalf("cross stream content = %q, want Hello", content.String())
	}
	if toolArgs.String() != `{"q":"x"}` {
		t.Fatalf("cross stream tool args = %q", toolArgs.String())
	}
	if finishReason != "tool_calls" || !doneSeen {
		t.Fatalf("cross stream finish_reason=%q done=%v", finishReason, doneSeen)
	}
	if streamUsage == nil || asInt(streamUsage["prompt_tokens"]) != 5 || asInt(streamUsage["completion_tokens"]) != 4 || asInt(streamUsage["total_tokens"]) != 9 {
		t.Fatalf("cross stream usage = %v", streamUsage)
	}

	logs := env.logs()
	if len(logs) != 1 {
		t.Fatalf("logs len = %d", len(logs))
	}
	entry := asMap(logs[0])
	if !asBool(entry["stream"]) || asString(entry["ingressProtocol"]) != "openai_chat" || asString(entry["upstreamProtocol"]) != "anthropic_messages" {
		t.Fatalf("cross stream log mismatch: %v", entry)
	}
	if asInt(entry["promptTokens"]) != 5 || asInt(entry["completionTokens"]) != 4 || asInt(entry["totalTokens"]) != 9 {
		t.Fatalf("cross stream log usage mismatch: %v", entry)
	}
}

func TestHubCircuitBreakerFallback(t *testing.T) {
	env := newTestEnv(t, 1)
	var primaryHits, secondaryHits atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		primaryHits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"boom"}`))
	}))
	defer primary.Close()
	secondary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secondaryHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-ok","object":"chat.completion","created":1,"model":"secondary-model","choices":[{"index":0,"message":{"role":"assistant","content":"from-secondary"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}`))
	}))
	defer secondary.Close()

	env.createChannel("primary", "openai_chat", primary.URL, "bearer", "sk-primary-key-1234567890")
	env.createChannel("secondary", "openai_chat", secondary.URL, "bearer", "sk-secondary-key-1234567890")
	env.createAlias("fallback-alias", target("primary", "m-primary", 1), target("secondary", "m-secondary", 2))
	_, clientKey := env.createClient("fallback-client", 0)
	env.enableDataPlane()

	reqBody := map[string]any{
		"model":    "fallback-alias",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	}
	resp, body := env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, reqBody)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first fallback request status = %d body %s", resp.StatusCode, body)
	}
	out := decodeMap(t, body)
	content := asString(asMap(asMap(asSlice(out["choices"])[0])["message"])["content"])
	if content != "from-secondary" {
		t.Fatalf("first fallback content = %q", content)
	}
	if primaryHits.Load() != 1 || secondaryHits.Load() != 1 {
		t.Fatalf("first fallback hits primary=%d secondary=%d", primaryHits.Load(), secondaryHits.Load())
	}

	resp, body = env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, reqBody)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("second fallback request status = %d body %s", resp.StatusCode, body)
	}
	if primaryHits.Load() != 1 {
		t.Fatalf("open primary was retried: hits=%d", primaryHits.Load())
	}
	if secondaryHits.Load() != 2 {
		t.Fatalf("secondary hits = %d, want 2", secondaryHits.Load())
	}

	_, statusBody := env.controlOK(http.MethodGet, "/api/status", nil)
	status := decodeMap(t, statusBody)
	healthByID := map[string]string{}
	for _, chRaw := range asSlice(status["channels"]) {
		ch := asMap(chRaw)
		healthByID[asString(ch["id"])] = asString(ch["health"])
	}
	if healthByID["primary"] != "open" {
		t.Fatalf("primary health = %q, want open", healthByID["primary"])
	}
	if healthByID["secondary"] != "healthy" {
		t.Fatalf("secondary health = %q, want healthy", healthByID["secondary"])
	}
	logs := env.logs()
	if len(logs) != 2 {
		t.Fatalf("logs len = %d, want 2", len(logs))
	}
	last := asMap(logs[len(logs)-1])
	if asString(last["channelId"]) != "secondary" {
		t.Fatalf("last log channel = %v, want secondary", last["channelId"])
	}
}
