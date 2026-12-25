package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/service"
	"linuxwebtool.local/local-tts/internal/store"
)

// End-to-end mock: real engines + real HTTP API, with loopback mock upstreams
// standing in for a local OpenAI-compatible TTS service and Azure Speech.
func TestEndToEndMockBackends(t *testing.T) {
	wav := testWAV()
	var localHits, azureHits int
	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localHits++
		if r.URL.Path != "/v1/audio/speech" || r.Header.Get("Content-Type") != "application/json" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		if body["input"] != "Hello local kokoro" || body["voice"] != "af_heart" || body["response_format"] != "wav" {
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(wav)
	}))
	defer localSrv.Close()

	azureSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		azureHits++
		raw, _ := io.ReadAll(r.Body)
		if r.Header.Get("Ocp-Apim-Subscription-Key") != "azure-test-key-123456" || !strings.Contains(string(raw), "Hello azure") || r.Header.Get("Content-Type") != "application/ssml+xml" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(wav)
	}))
	defer azureSrv.Close()

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc, err := service.New(st, service.Options{
		AllowLoopback: true,
		Now:           func() time.Time { return time.Date(2026, 12, 25, 8, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := New(svc, Options{UI: fstest.MapFS{"index.html": {Data: []byte("ok")}}, Secret: testSecret})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	do := func(method, path string, body any, headers map[string]string) (int, []byte) {
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, rd)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, raw
	}
	auth := map[string]string{"X-LWT-Internal-Secret": testSecret}
	caller := map[string]string{"X-LWT-Internal-Secret": testSecret, "X-LWT-Caller-Plugin": "daily-english"}

	// Configure local OpenAI-compatible base URL via settings API.
	status, raw := do("PUT", "/api/settings", map[string]any{
		"localOpenAI": map[string]any{"baseUrl": localSrv.URL + "/v1", "model": "kokoro", "defaultVoice": "af_heart"},
	}, auth)
	if status != http.StatusOK {
		t.Fatalf("put local settings = %d %s", status, raw)
	}
	// Synthesize through the local OpenAI-compatible backend.
	status, raw = do("POST", "/api/synthesize", model.SynthesizeRequest{Text: "Hello local kokoro", Backend: "local-openai"}, caller)
	if status != http.StatusOK || localHits != 1 {
		t.Fatalf("local synth = %d hits=%d %s", status, localHits, raw)
	}
	var meta model.SynthesisMeta
	_ = json.Unmarshal(raw, &meta)
	// Second identical request is a cache hit and must not hit the upstream.
	status, raw = do("POST", "/api/synthesize", model.SynthesizeRequest{Text: "Hello local kokoro", Backend: "local-openai"}, caller)
	var meta2 model.SynthesisMeta
	_ = json.Unmarshal(raw, &meta2)
	if status != http.StatusOK || !meta2.Cached || localHits != 1 || meta2.AudioID != meta.AudioID {
		t.Fatalf("cache hit failed: status=%d cached=%v hits=%d", status, meta2.Cached, localHits)
	}
	// Fetch the audio with Range.
	req, _ := http.NewRequest("GET", ts.URL+"/api/audio/"+meta.AudioID, nil)
	req.Header.Set("X-LWT-Internal-Secret", testSecret)
	req.Header.Set("X-LWT-Caller-Plugin", "daily-english")
	req.Header.Set("Range", "bytes=0-43")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	part, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent || len(part) != 44 || string(part[:4]) != "RIFF" {
		t.Fatalf("range fetch = %d len=%d", resp.StatusCode, len(part))
	}

	// Azure requires explicit online opt-in.
	status, raw = do("PUT", "/api/settings", map[string]any{
		"azure": map[string]any{"endpoint": azureSrv.URL + "/cognitiveservices/v1", "defaultVoice": "en-US-JennyNeural"},
	}, auth)
	if status != http.StatusOK {
		t.Fatalf("put azure settings = %d %s", status, raw)
	}
	status, raw = do("POST", "/api/synthesize", model.SynthesizeRequest{Text: "Hello azure", Backend: "azure"}, caller)
	if status != http.StatusForbidden || azureHits != 0 {
		t.Fatalf("azure while disabled = %d hits=%d %s", status, azureHits, raw)
	}
	status, raw = do("PUT", "/api/settings", map[string]any{"onlineEnabled": true, "backend": "azure", "fallbackEnabled": false}, auth)
	if status != http.StatusOK {
		t.Fatalf("enable online = %d %s", status, raw)
	}
	// Missing key is reported as not configured before any upstream call.
	status, raw = do("POST", "/api/synthesize", model.SynthesizeRequest{Text: "Hello azure"}, caller)
	if status != http.StatusUnprocessableEntity || azureHits != 0 {
		t.Fatalf("azure without key = %d hits=%d %s", status, azureHits, raw)
	}
	// Saving the Azure key (never echoed back), then synthesizing succeeds.
	status, raw = do("PUT", "/api/credentials/azure", map[string]any{"apiKey": "azure-test-key-123456"}, auth)
	if status != http.StatusOK || !strings.Contains(string(raw), `"hasKey":true`) || strings.Contains(string(raw), "azure-test-key-123456") {
		t.Fatalf("azure credential = %d %s", status, raw)
	}
	status, raw = do("POST", "/api/synthesize", model.SynthesizeRequest{Text: "Hello azure"}, caller)
	if status != http.StatusOK || azureHits != 1 {
		t.Fatalf("azure synth = %d hits=%d %s", status, azureHits, raw)
	}
	// Re-saving the same endpoint keeps the credential; changing it clears it.
	status, raw = do("PUT", "/api/settings", map[string]any{
		"azure": map[string]any{"endpoint": azureSrv.URL + "/cognitiveservices/v1"},
	}, auth)
	if status != http.StatusOK || strings.Contains(string(raw), "azure-test-key-123456") {
		t.Fatalf("re-put same endpoint = %d %s", status, raw)
	}
	if !svc.CredentialStatus()[model.ProviderAzure].HasKey {
		t.Fatalf("credential cleared on unchanged endpoint")
	}
	status, raw = do("PUT", "/api/settings", map[string]any{
		"azure": map[string]any{"endpoint": "https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1"},
	}, auth)
	if status != http.StatusOK || !strings.Contains(string(raw), `"azure"`) || !strings.Contains(string(raw), "resetCredentials") {
		t.Fatalf("change azure endpoint = %d %s", status, raw)
	}
	if svc.CredentialStatus()[model.ProviderAzure].HasKey {
		t.Fatalf("credential not cleared after endpoint change")
	}
	// Unreachable upstream yields 502 with sanitised error, not 500.
	status, raw = do("PUT", "/api/settings", map[string]any{
		"localOpenAI": map[string]any{"baseUrl": "http://127.0.0.1:1/v1"},
	}, auth)
	if status != http.StatusOK {
		t.Fatalf("put dead local = %d %s", status, raw)
	}
	status, raw = do("POST", "/api/synthesize", model.SynthesizeRequest{Text: "dead target", Backend: "local-openai"}, caller)
	if status != http.StatusBadGateway || !strings.Contains(string(raw), "backend_error") {
		t.Fatalf("dead upstream = %d %s", status, raw)
	}
	// Ensure the service context is not leaking in-flight count.
	if got := svc.Status(context.Background()).InFlight; got != 0 {
		t.Fatalf("inFlight = %d", got)
	}
	_ = binary.LittleEndian
}
