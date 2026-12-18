package proxy_test

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/ai-gateway/internal/breaker"
	"linuxwebtool.local/ai-gateway/internal/config"
	"linuxwebtool.local/ai-gateway/internal/protocol"
	"linuxwebtool.local/ai-gateway/internal/proxy"
	"linuxwebtool.local/ai-gateway/internal/store"
)

func newProxyEnv(t *testing.T, upstreamURL string) (*proxy.Proxy, string) {
	t.Helper()
	st, err := store.Load(t.TempDir(), "admin-token-for-tests")
	if err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	_, key, _, err := st.CreateClient("test-client", nil, nil, 0)
	if err != nil {
		t.Fatalf("CreateClient: %v", err)
	}
	ch := store.Channel{
		ID:                "ch1",
		Name:              "test",
		UpstreamProtocol:  protocol.ProtoOpenAIChat,
		BaseURL:           upstreamURL,
		AuthStyle:         "bearer",
		Enabled:           true,
		AllowInsecureHTTP: true,
		AllowPrivate:      true,
	}
	if _, _, err := st.PutChannel(ch, "up-key", false); err != nil {
		t.Fatalf("PutChannel: %v", err)
	}
	if _, _, err := st.PutAlias(store.Alias{
		Alias:   "vision",
		Enabled: true,
		Targets: []store.AliasTarget{{ChannelID: "ch1", UpstreamModel: "up-model"}},
	}); err != nil {
		t.Fatalf("PutAlias: %v", err)
	}
	if _, _, err := st.UpdateSettings(func(s *config.Settings) error {
		s.DataPlaneEnabled = true
		return nil
	}); err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	return proxy.New(st, breaker.New(3, 30*time.Second)), key
}

func doProxyRequest(t *testing.T, px *proxy.Proxy, key, body string) *http.Response {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	rec := httptest.NewRecorder()
	px.ServeHTTP(rec, req)
	return rec.Result()
}

func TestSameProtocolImagePolicy(t *testing.T) {
	var calls int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"chatcmpl-1","object":"chat.completion","model":"up-model","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer upstream.Close()
	px, key := newProxyEnv(t, upstream.URL)

	valid := `{"model":"vision","messages":[{"role":"user","content":[{"type":"text","text":"what"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}`
	resp := doProxyRequest(t, px, key, valid)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid base64 image status = %d body=%s", resp.StatusCode, body)
	}
	if atomic.LoadInt32(&calls) != 1 {
		t.Fatalf("upstream calls = %d, want 1", calls)
	}

	cases := []struct {
		name string
		body string
	}{
		{"remote_http", `{"model":"vision","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"http://169.254.169.254/latest/meta-data"}}]}]}`},
		{"remote_https", `{"model":"vision","messages":[{"role":"user","content":[{"type":"image_url","image_url":"https://example.com/a.png"}]}]}`},
		{"svg", `{"model":"vision","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}}]}]}`},
	}
	for _, tc := range cases {
		resp := doProxyRequest(t, px, key, tc.body)
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s status = %d body=%s, want 400", tc.name, resp.StatusCode, body)
		}
	}
	if atomic.LoadInt32(&calls) != 1 {
		t.Fatalf("unsafe requests reached upstream: calls = %d", calls)
	}
}

func TestRequestBodyLimitReturns413(t *testing.T) {
	if config.DefaultSettings().MaxBodyBytes < 8*1024*1024 {
		t.Fatalf("default MaxBodyBytes = %d, want >= 8 MiB", config.DefaultSettings().MaxBodyBytes)
	}
	px, key := newProxyEnv(t, "http://127.0.0.1:1")
	limit := config.DefaultSettings().MaxBodyBytes
	var buf bytes.Buffer
	buf.WriteString(`{"model":"vision","messages":[{"role":"user","content":"`)
	buf.Write(bytes.Repeat([]byte("a"), int(limit)+1))
	buf.WriteString(`"}]}`)
	resp := doProxyRequest(t, px, key, buf.String())
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d body=%s, want 413", resp.StatusCode, body)
	}
}
