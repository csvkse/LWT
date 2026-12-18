package hub_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestModelContextMetadataExposed(t *testing.T) {
	env := newTestEnv(t, 3)
	upstream := httptest.NewServer(http.NotFoundHandler())
	defer upstream.Close()
	env.createChannel("ch_meta", "openai_chat", upstream.URL, "bearer", "sk-test-meta-channel-0001")
	env.controlOK(http.MethodPost, "/api/aliases", map[string]any{
		"alias": "meta-model", "confirm": true,
		"targets":         []any{target("ch_meta", "up-meta", 1)},
		"contextWindow":   128000,
		"maxOutputTokens": 8192,
	})
	env.createAlias("plain-model", target("ch_meta", "up-plain", 1))
	_, key := env.createClient("meta", 0)
	env.enableDataPlane()

	for _, path := range []string{"/models", "/v1/models"} {
		resp, body := env.dataPlane(http.MethodGet, path, key, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%s", path, resp.StatusCode, body)
		}
		var out struct {
			Data []map[string]any `json:"data"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatalf("decode %s: %v", path, err)
		}
		found := false
		for _, item := range out.Data {
			switch item["id"] {
			case "meta-model":
				found = true
				if item["context_window"] != float64(128000) || item["max_output_tokens"] != float64(8192) {
					t.Fatalf("%s meta-model missing metadata: %v", path, item)
				}
			case "plain-model":
				if _, ok := item["context_window"]; ok {
					t.Fatalf("%s plain-model leaked context_window: %v", path, item)
				}
				if _, ok := item["max_output_tokens"]; ok {
					t.Fatalf("%s plain-model leaked max_output_tokens: %v", path, item)
				}
			}
		}
		if !found {
			t.Fatalf("%s missing meta-model: %s", path, body)
		}
	}

	for _, path := range []string{"/v1/models/meta-model", "/models/meta-model"} {
		resp, body := env.dataPlane(http.MethodGet, path, key, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%s", path, resp.StatusCode, body)
		}
		item := decodeJSONAny(t, body)
		if asInt(item["context_window"]) != 128000 || asInt(item["max_output_tokens"]) != 8192 {
			t.Fatalf("GET %s missing metadata: %s", path, body)
		}
	}

	resp, body := env.dataPlane(http.MethodGet, "/v1/models/plain-model", key, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET plain-model status=%d body=%s", resp.StatusCode, body)
	}
	plain := decodeJSONAny(t, body)
	if _, ok := plain["context_window"]; ok {
		t.Fatalf("plain-model leaked context_window: %s", body)
	}
	if _, ok := plain["max_output_tokens"]; ok {
		t.Fatalf("plain-model leaked max_output_tokens: %s", body)
	}

	resp, data := env.control(http.MethodPost, "/api/aliases", map[string]any{
		"alias": "bad-model", "confirm": true,
		"targets":       []any{target("ch_meta", "up-bad", 1)},
		"contextWindow": -1,
	}, env.secret)
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("negative contextWindow accepted: %s", data)
	}
}
