package hub_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"linuxwebtool.local/ai-gateway/internal/store"
)

func createScopedClient(t *testing.T, env *testEnv, name string, aliases []string) (string, string) {
	t.Helper()
	resp, _ := env.controlOK(http.MethodPost, "/api/clients", map[string]any{
		"name":           name,
		"confirm":        true,
		"allowedAliases": aliases,
	})
	id := asString(resp["id"])
	key := asString(resp["apiKey"])
	if id == "" || key == "" {
		t.Fatalf("createScopedClient missing fields: %v", resp)
	}
	return id, key
}

func decodeJSONAny(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	return decodeMap(t, raw)
}

func TestModelEndpointsScopeAndPassthrough(t *testing.T) {
	env := newTestEnv(t, 3)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req map[string]any
		_ = json.Unmarshal(raw, &req)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-pt","object":"chat.completion","created":1,"model":"` + asString(req["model"]) + `","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer upstream.Close()

	env.createChannel("ch_alias", "openai_chat", upstream.URL, "bearer", "sk-test-alias-channel-0001")
	env.createAlias("alias-a", target("ch_alias", "up-a", 1))
	env.createAlias("alias-b", target("ch_alias", "up-b", 1))
	env.controlOK(http.MethodPost, "/api/aliases", map[string]any{
		"alias": "alias-off", "enabled": false, "confirm": true,
		"targets": []any{target("ch_alias", "up-off", 1)},
	})
	env.controlOK(http.MethodPost, "/api/channels", map[string]any{
		"id": "ch_pass", "name": "ch_pass", "upstreamProtocol": "openai_chat", "baseUrl": upstream.URL,
		"authStyle": "bearer", "apiKey": "sk-test-pass-channel-0002", "confirm": true,
		"allowInsecureHttp": true, "allowPrivate": true, "allowPassthroughModels": true,
		"allowedModels": []string{"up-model-x"},
	})
	env.controlOK(http.MethodPost, "/api/channels", map[string]any{
		"id": "ch_hidden", "name": "ch_hidden", "upstreamProtocol": "openai_chat", "baseUrl": upstream.URL,
		"authStyle": "bearer", "apiKey": "sk-test-hidden-channel-0003", "confirm": true,
		"allowInsecureHttp": true, "allowPrivate": true,
		"allowedModels": []string{"hidden-model"},
	})
	_, scopedKey := createScopedClient(t, env, "scoped", []string{"alias-a"})
	_, fullKey := env.createClient("full", 0)
	env.enableDataPlane()

	// GET /models root alias with OpenAI shape.
	resp, body := env.dataPlane(http.MethodGet, "/models", fullKey, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /models status = %d body %s", resp.StatusCode, body)
	}
	out := decodeJSONAny(t, body)
	data := asSlice(out["data"])
	ids := map[string]bool{}
	for _, raw := range data {
		ids[asString(asMap(raw)["id"])] = true
	}
	for _, want := range []string{"alias-a", "alias-b", "up-model-x"} {
		if !ids[want] {
			t.Fatalf("GET /models missing %q: %s", want, body)
		}
	}
	if ids["alias-off"] || ids["hidden-model"] {
		t.Fatalf("GET /models exposed disabled/non-passthrough models: %s", body)
	}

	// Scoped client only sees allowed alias.
	resp, body = env.dataPlane(http.MethodGet, "/models", scopedKey, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("scoped GET /models status = %d", resp.StatusCode)
	}
	scoped := decodeJSONAny(t, body)
	sdata := asSlice(scoped["data"])
	if len(sdata) != 1 || asString(asMap(sdata[0])["id"]) != "alias-a" {
		t.Fatalf("scoped GET /models = %s", body)
	}

	// Single model endpoints: OpenAI, root, Anthropic shape, Gemini shape.
	for _, path := range []string{"/v1/models/alias-a", "/models/alias-a"} {
		resp, body = env.dataPlane(http.MethodGet, path, fullKey, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s status = %d body %s", path, resp.StatusCode, body)
		}
		item := decodeJSONAny(t, body)
		if asString(item["id"]) != "alias-a" || asString(item["object"]) != "model" {
			t.Fatalf("%s body = %s", path, body)
		}
	}
	resp, body = env.dataPlane(http.MethodGet, "/v1/models/up-model-x", fullKey, nil)
	if resp.StatusCode != http.StatusOK || asString(decodeJSONAny(t, body)["owned_by"]) != "lwt-upstream" {
		t.Fatalf("passthrough detail status=%d body=%s", resp.StatusCode, body)
	}
	resp, _ = env.dataPlane(http.MethodGet, "/v1/models/alias-b", scopedKey, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("scoped disallowed model detail status = %d, want 404", resp.StatusCode)
	}
	req, _ := http.NewRequest(http.MethodGet, env.server.URL+"/v1/models/alias-a", nil)
	req.Header.Set("Authorization", "Bearer "+fullKey)
	req.Header.Set("anthropic-version", "2023-06-01")
	aresp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("anthropic model detail: %v", err)
	}
	abody, _ := io.ReadAll(aresp.Body)
	_ = aresp.Body.Close()
	if aresp.StatusCode != http.StatusOK || asString(decodeJSONAny(t, abody)["type"]) != "model" {
		t.Fatalf("anthropic detail status=%d body=%s", aresp.StatusCode, abody)
	}
	resp, body = env.dataPlane(http.MethodGet, "/v1beta/models/alias-a", fullKey, nil)
	if resp.StatusCode != http.StatusOK || asString(decodeJSONAny(t, body)["name"]) != "models/alias-a" {
		t.Fatalf("gemini detail status=%d body=%s", resp.StatusCode, body)
	}
	resp, body = env.dataPlane(http.MethodGet, "/v1beta/models/models/alias-a", fullKey, nil)
	if resp.StatusCode != http.StatusOK || asString(decodeJSONAny(t, body)["name"]) != "models/alias-a" {
		t.Fatalf("gemini models/ prefix detail status=%d body=%s", resp.StatusCode, body)
	}

	// Global passthrough reveals hidden-model when enabled.
	env.controlOK(http.MethodPut, "/api/settings", map[string]any{
		"confirm": true, "allowPassthroughModels": true,
	})
	resp, body = env.dataPlane(http.MethodGet, "/v1/models", fullKey, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "hidden-model") {
		t.Fatalf("global passthrough missing hidden-model: status=%d body=%s", resp.StatusCode, body)
	}

	// Direct request using passthrough model name routes to channel.
	resp, body = env.dataPlane(http.MethodPost, "/v1/chat/completions", fullKey, map[string]any{
		"model":    "up-model-x",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "up-model-x") {
		t.Fatalf("passthrough request status=%d body=%s", resp.StatusCode, body)
	}
}

func TestCountTokensEndpoint(t *testing.T) {
	env := newTestEnv(t, 3)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"m","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer upstream.Close()
	env.createChannel("ch_tok", "openai_chat", upstream.URL, "bearer", "sk-test-token-channel-0001")
	env.createAlias("tok-alias", target("ch_tok", "m", 1))
	_, key := env.createClient("tok-client", 0)
	env.enableDataPlane()

	resp, body := env.dataPlane(http.MethodPost, "/v1/messages/count_tokens", key, map[string]any{
		"model":    "tok-alias",
		"system":   "You are a helpful assistant.",
		"messages": []any{map[string]any{"role": "user", "content": "hello world"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("count_tokens status = %d body %s", resp.StatusCode, body)
	}
	if got := resp.Header.Get("X-LWT-Token-Estimate"); got != "heuristic" {
		t.Fatalf("X-LWT-Token-Estimate = %q", got)
	}
	out := decodeJSONAny(t, body)
	if asInt(out["input_tokens"]) <= 0 {
		t.Fatalf("input_tokens = %v, want > 0", out["input_tokens"])
	}
	resp, body = env.dataPlane(http.MethodPost, "/v1/messages/count_tokens", key, map[string]any{"model": "unknown-model", "messages": []any{}})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown model count_tokens status = %d body %s", resp.StatusCode, body)
	}
	resp, _ = env.dataPlane(http.MethodPost, "/v1/messages/count_tokens", key, map[string]any{"messages": []any{}})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing model count_tokens status = %d, want 400", resp.StatusCode)
	}
}

func TestSameProtocolStreamUsageInjectionAndLog(t *testing.T) {
	env := newTestEnv(t, 3)
	var capturedBody map[string]any
	var mu sync.Mutex
	chunk1 := "data: {\"id\":\"chatcmpl-s\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"up-s\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n"
	chunk2 := "data: {\"id\":\"chatcmpl-s\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"up-s\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"
	chunk3 := "data: {\"id\":\"chatcmpl-s\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"up-s\",\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":5,\"total_tokens\":12}}\n\n"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		capturedBody = decodeMap(t, raw)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, chunk1+chunk2+chunk3+"data: [DONE]\n\n")
	}))
	defer upstream.Close()
	env.createChannel("ch_s", "openai_chat", upstream.URL, "bearer", "sk-test-stream-channel-0001")
	env.createAlias("s-alias", target("ch_s", "up-s", 1))
	_, key := env.createClient("s-client", 0)
	env.enableDataPlane()

	payload, _ := json.Marshal(map[string]any{
		"model":    "s-alias",
		"stream":   true,
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	})
	req, _ := http.NewRequest(http.MethodPost, env.server.URL+"/v1/chat/completions", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stream status = %d body %s", resp.StatusCode, raw)
	}
	if !bytes.Contains(raw, []byte(chunk3)) || !bytes.Contains(raw, []byte("[DONE]")) {
		t.Fatalf("same-protocol stream bytes not passed through: %s", raw)
	}
	mu.Lock()
	upBody := capturedBody
	mu.Unlock()
	so := asMap(upBody["stream_options"])
	if so == nil || !asBool(so["include_usage"]) {
		t.Fatalf("upstream body missing stream_options.include_usage: %v", upBody)
	}
	logs := env.logs()
	if len(logs) != 1 {
		t.Fatalf("logs len = %d", len(logs))
	}
	entry := asMap(logs[0])
	if asInt(entry["promptTokens"]) != 7 || asInt(entry["completionTokens"]) != 5 || asInt(entry["totalTokens"]) != 12 {
		t.Fatalf("same-protocol stream log usage mismatch: %v", entry)
	}
}

func TestSameProtocolAnthropicStreamUsageLog(t *testing.T) {
	env := newTestEnv(t, 3)
	stream := "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-up\",\"usage\":{\"input_tokens\":4,\"output_tokens\":0}}}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n" +
		"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":3}}\n\n" +
		"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, stream)
	}))
	defer upstream.Close()
	env.createChannel("ch_anth", "anthropic_messages", upstream.URL, "x-api-key", "sk-test-anth-channel-0001")
	env.createAlias("a-alias", target("ch_anth", "claude-up", 1))
	_, key := env.createClient("a-client", 0)
	env.enableDataPlane()
	payload, _ := json.Marshal(map[string]any{
		"model":      "a-alias",
		"stream":     true,
		"max_tokens": 32,
		"messages":   []any{map[string]any{"role": "user", "content": "hi"}},
	})
	req, _ := http.NewRequest(http.MethodPost, env.server.URL+"/v1/messages", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("anthropic-version", "2023-06-01")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("anthropic stream: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("anthropic stream status = %d", resp.StatusCode)
	}
	logs := env.logs()
	if len(logs) != 1 {
		t.Fatalf("logs len = %d", len(logs))
	}
	entry := asMap(logs[0])
	if asInt(entry["promptTokens"]) != 4 || asInt(entry["completionTokens"]) != 3 || asInt(entry["totalTokens"]) != 7 {
		t.Fatalf("anthropic same-protocol stream usage mismatch: %v", entry)
	}
}

func TestChannelSyncModelsAndResetBreaker(t *testing.T) {
	env := newTestEnv(t, 1)
	var gotAuth string
	modelsUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1beta/models":
			_, _ = w.Write([]byte(`{"models":[{"name":"models/gem-b"},{"name":"models/gem-a"}]}`))
		default:
			_, _ = w.Write([]byte(`{"data":[{"id":"z-model"},{"id":"a-model"},{"id":"a-model"}]}`))
		}
	}))
	defer modelsUpstream.Close()
	env.createChannel("ch_sync", "openai_chat", modelsUpstream.URL, "bearer", "sk-test-sync-channel-0001")
	resp, body := env.control(http.MethodPost, "/api/channels/ch_sync/sync-models", map[string]any{}, env.secret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("sync-models status = %d body %s", resp.StatusCode, body)
	}
	out := decodeJSONAny(t, body)
	if asInt(out["count"]) != 2 {
		t.Fatalf("sync models count = %v body %s", out["count"], body)
	}
	models := asSlice(out["models"])
	if len(models) != 2 || asString(models[0]) != "a-model" || asString(models[1]) != "z-model" {
		t.Fatalf("sync models = %s", body)
	}
	if gotAuth != "Bearer sk-test-sync-channel-0001" {
		t.Fatalf("sync auth header = %q", gotAuth)
	}
	_, chBody := env.controlOK(http.MethodGet, "/api/channels/ch_sync", nil)
	chView := asMap(decodeJSONAny(t, chBody)["channel"])
	if asInt(chView["modelsCount"]) != 2 || asString(chView["modelsSyncedAt"]) == "" {
		t.Fatalf("channel view missing synced metadata: %s", chBody)
	}
	_, mBody := env.controlOK(http.MethodGet, "/api/channels/ch_sync/models", nil)
	if asInt(decodeJSONAny(t, mBody)["count"]) != 2 {
		t.Fatalf("channel models endpoint mismatch: %s", mBody)
	}

	// Gemini shape sync.
	env.createChannel("ch_gem", "gemini_native", modelsUpstream.URL, "x-goog-api-key", "sk-test-gem-channel-0002")
	resp, body = env.control(http.MethodPost, "/api/channels/ch_gem/sync-models", nil, env.secret)
	if resp.StatusCode != http.StatusOK || asInt(decodeJSONAny(t, body)["count"]) != 2 {
		t.Fatalf("gemini sync status=%d body=%s", resp.StatusCode, body)
	}
	gmodels := asSlice(decodeJSONAny(t, body)["models"])
	if asString(gmodels[0]) != "gem-a" || asString(gmodels[1]) != "gem-b" {
		t.Fatalf("gemini models = %s", body)
	}

	// SSRF rejection in sync-models (channel stored with allowPrivate=false).
	if _, _, err := env.store.PutChannel(storeChannel("ch_ssrf", "http://localhost:18080", false), "sk-test-ssrf-channel-0003", false); err != nil {
		t.Fatalf("PutChannel ch_ssrf: %v", err)
	}
	resp, body = env.control(http.MethodPost, "/api/channels/ch_ssrf/sync-models", nil, env.secret)
	if resp.StatusCode == http.StatusOK || !strings.Contains(string(body), "SSRF") && !strings.Contains(string(body), "blocked") {
		t.Fatalf("ssrf sync status=%d body=%s", resp.StatusCode, body)
	}

	// Breaker reset.
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"boom"}`))
	}))
	defer failing.Close()
	env.createChannel("ch_fail", "openai_chat", failing.URL, "bearer", "sk-test-fail-channel-0004")
	env.createAlias("fail-alias", target("ch_fail", "m", 1))
	_, clientKey := env.createClient("reset-client", 0)
	env.enableDataPlane()
	resp, _ = env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, map[string]any{
		"model": "fail-alias", "messages": []any{map[string]any{"role": "user", "content": "hi"}},
	})
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("expected upstream failure to open breaker")
	}
	_, itemBody := env.controlOK(http.MethodGet, "/api/channels/ch_fail", nil)
	if asString(asMap(decodeJSONAny(t, itemBody)["channel"])["health"]) != "open" {
		t.Fatalf("breaker did not open: %s", itemBody)
	}
	_, resetBody := env.controlOK(http.MethodPost, "/api/channels/ch_fail/reset-breaker", nil)
	if heal := asString(asMap(decodeJSONAny(t, resetBody)["channel"])["health"]); heal != "healthy" {
		t.Fatalf("breaker reset health = %q body %s", heal, resetBody)
	}
}

func TestAliasesBatch(t *testing.T) {
	env := newTestEnv(t, 3)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer upstream.Close()
	env.createChannel("ch_batch", "openai_chat", upstream.URL, "bearer", "sk-test-batch-channel-0001")
	resp, body := env.control(http.MethodPost, "/api/aliases/batch", map[string]any{
		"confirm":   true,
		"channelId": "ch_batch",
		"models":    []string{"m1", "m2"},
	}, env.secret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("batch create status=%d body=%s", resp.StatusCode, body)
	}
	out := decodeJSONAny(t, body)
	if asInt(out["created"]) != 2 || asInt(out["updated"]) != 0 {
		t.Fatalf("batch create counts = %s", body)
	}
	resp, body = env.control(http.MethodPost, "/api/aliases/batch", map[string]any{
		"confirm":   true,
		"channelId": "ch_batch",
		"models":    []string{"m2", "m3"},
	}, env.secret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("batch update status=%d body=%s", resp.StatusCode, body)
	}
	out = decodeJSONAny(t, body)
	if asInt(out["created"]) != 1 || asInt(out["updated"]) != 1 {
		t.Fatalf("batch update counts = %s", body)
	}
	_, listBody := env.controlOK(http.MethodGet, "/api/aliases", nil)
	aliases := asSlice(decodeJSONAny(t, listBody)["aliases"])
	if len(aliases) != 3 {
		t.Fatalf("aliases len = %d body %s", len(aliases), listBody)
	}
	// Explicit aliases list form + invalid channel.
	resp, body = env.control(http.MethodPost, "/api/aliases/batch", map[string]any{
		"confirm": true,
		"aliases": []any{map[string]any{
			"alias": "explicit-alias", "enabled": true,
			"targets": []any{target("ch_batch", "up-explicit", 2)},
		}},
	}, env.secret)
	if resp.StatusCode != http.StatusOK || asInt(decodeJSONAny(t, body)["created"]) != 1 {
		t.Fatalf("explicit batch status=%d body=%s", resp.StatusCode, body)
	}
	resp, body = env.control(http.MethodPost, "/api/aliases/batch", map[string]any{
		"confirm":   true,
		"channelId": "missing", "models": []string{"m4"},
	}, env.secret)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid batch channel status=%d body=%s", resp.StatusCode, body)
	}
}

func TestChannelMultiKeyPoolRoundRobinAndFailover(t *testing.T) {
	env := newTestEnv(t, 3)
	var mu sync.Mutex
	counts := map[string]int{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req map[string]any
		_ = json.Unmarshal(raw, &req)
		auth := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		mu.Lock()
		counts[auth]++
		mu.Unlock()
		if asString(req["model"]) == "fail-model" && auth == "sk-test-pool-key-one-0001" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"bad key"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-pool","object":"chat.completion","created":1,"model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer upstream.Close()

	resp, body := env.control(http.MethodPost, "/api/channels", map[string]any{
		"id": "ch_pool", "name": "ch_pool", "upstreamProtocol": "openai_chat", "baseUrl": upstream.URL,
		"authStyle": "bearer", "apiKeys": []string{"sk-test-pool-key-one-0001", "sk-test-pool-key-two-0002"},
		"confirm": true, "allowInsecureHttp": true, "allowPrivate": true,
	}, env.secret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create pool channel status=%d body=%s", resp.StatusCode, body)
	}
	ch := asMap(decodeJSONAny(t, body)["channel"])
	if asInt(ch["keyCount"]) != 2 || !asBool(ch["hasKey"]) {
		t.Fatalf("pool channel view = %v", ch)
	}
	if _, exists := ch["apiKeys"]; exists {
		t.Fatalf("channel view exposes apiKeys: %v", ch)
	}
	if strings.Contains(string(body), "sk-test-pool-key-one-0001") || strings.Contains(string(body), "sk-test-pool-key-two-0002") {
		t.Fatalf("create response leaked plaintext keys")
	}
	env.createAlias("pool-alias", target("ch_pool", "ok-model", 1))

	resp, body = env.control(http.MethodPost, "/api/channels", map[string]any{
		"id": "ch_failover", "name": "ch_failover", "upstreamProtocol": "openai_chat", "baseUrl": upstream.URL,
		"authStyle": "bearer", "apiKeys": []string{"sk-test-pool-key-one-0001", "sk-test-pool-key-two-0002"},
		"confirm": true, "allowInsecureHttp": true, "allowPrivate": true,
	}, env.secret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create failover channel status=%d body=%s", resp.StatusCode, body)
	}
	env.createAlias("fo-alias", target("ch_failover", "fail-model", 1))
	_, clientKey := env.createClient("pool-client", 0)
	env.enableDataPlane()

	// Round-robin: 4 requests, each key used twice.
	for i := 0; i < 4; i++ {
		resp, body = env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, map[string]any{
			"model": "pool-alias", "messages": []any{map[string]any{"role": "user", "content": "hi"}},
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("pool request %d status=%d body=%s", i, resp.StatusCode, body)
		}
	}
	mu.Lock()
	c1, c2 := counts["sk-test-pool-key-one-0001"], counts["sk-test-pool-key-two-0002"]
	mu.Unlock()
	if c1 != 2 || c2 != 2 {
		t.Fatalf("round-robin key counts = %d/%d, want 2/2", c1, c2)
	}

	// Failover: first key 401, second key succeeds.
	resp, body = env.dataPlane(http.MethodPost, "/v1/chat/completions", clientKey, map[string]any{
		"model": "fo-alias", "messages": []any{map[string]any{"role": "user", "content": "hi"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("failover request status=%d body=%s", resp.StatusCode, body)
	}
	mu.Lock()
	fc1, fc2 := counts["sk-test-pool-key-one-0001"], counts["sk-test-pool-key-two-0002"]
	mu.Unlock()
	if fc1 <= c1 || fc2 <= c2 {
		t.Fatalf("failover did not try both keys: before=%d/%d after=%d/%d", c1, c2, fc1, fc2)
	}

	// No plaintext keys persisted anywhere.
	if err := filepath.WalkDir(env.dir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if bytes.Contains(data, []byte("sk-test-pool-key-")) {
			t.Fatalf("plaintext pool key stored in %s", d.Name())
		}
		return nil
	}); err != nil {
		t.Fatalf("walk state dir: %v", err)
	}

	// apiKey and apiKeys together rejected.
	resp, _ = env.control(http.MethodPost, "/api/channels", map[string]any{
		"id": "ch_bad", "name": "ch_bad", "upstreamProtocol": "openai_chat", "baseUrl": upstream.URL,
		"authStyle": "bearer", "apiKey": "sk-test-single-0003", "apiKeys": []string{"sk-test-pool-key-one-0001"},
		"confirm": true, "allowInsecureHttp": true, "allowPrivate": true,
	}, env.secret)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("apiKey+apiKeys status = %d, want 400", resp.StatusCode)
	}

}

func storeChannel(id, baseURL string, allowPrivate bool) store.Channel {
	return store.Channel{ID: id, Name: id, UpstreamProtocol: "openai_chat", BaseURL: baseURL, AuthStyle: "bearer", Enabled: true, AllowInsecureHTTP: true, AllowPrivate: allowPrivate}
}
