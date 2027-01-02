package lwtkit

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPluginInvokeClient_HostProxy(t *testing.T) {
	var gotMethod string
	var gotPath string
	var gotSecret string
	var gotBearer string
	var gotCaller string
	var gotIdemHeader string
	var gotEnvelope PluginInvokeRequest

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotSecret = r.Header.Get(HeaderInternalSecret)
		gotBearer = r.Header.Get("Authorization")
		gotCaller = r.Header.Get(HeaderCallerPlugin)
		gotIdemHeader = r.Header.Get(HeaderIdempotencyKey)

		if err := json.NewDecoder(r.Body).Decode(&gotEnvelope); err != nil {
			t.Errorf("decode envelope: %v", err)
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}

		resp := PluginInvokeResponse{
			Success:    true,
			StatusCode: http.StatusOK,
			Output:     `{"ok":true,"id":"bnd_123"}`,
			DurationMs: 12.5,
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	defer srv.Close()

	cli := NewPluginInvokeClient(srv.URL, "sec-xyz", "signal-watch", 5*time.Second)

	var out struct {
		OK bool   `json:"ok"`
		ID string `json:"id"`
	}
	resp, err := cli.InvokeJSON(context.Background(), "obsidian-vault", "/api/v1/bindings", map[string]any{
		"vaultId":      "vlt_main",
		"targetSubdir": "SignalWatch",
	}, &out, &InvokeOptions{
		Method:         http.MethodPost,
		BearerToken:    "tok-abc",
		IdempotencyKey: "idem-001",
		CallerAuth:     "plugin",
		MaxRetries:     2,
		Headers:        map[string]string{"X-Custom": "v1"},
	})
	if err != nil {
		t.Fatalf("InvokeJSON unexpected error: %v", err)
	}
	if !resp.Success || resp.StatusCode != http.StatusOK {
		t.Fatalf("unexpected response: %+v", resp)
	}
	if !out.OK || out.ID != "bnd_123" {
		t.Fatalf("unexpected decoded out: %+v", out)
	}
	if gotMethod != http.MethodPost || gotPath != "/api/Plugins/Invoke" {
		t.Fatalf("unexpected request target: %s %s", gotMethod, gotPath)
	}
	if gotSecret != "sec-xyz" {
		t.Fatalf("expected internal secret 'sec-xyz', got %q", gotSecret)
	}
	if gotBearer != "Bearer tok-abc" {
		t.Fatalf("expected bearer header 'Bearer tok-abc', got %q", gotBearer)
	}
	if gotCaller != "signal-watch" {
		t.Fatalf("expected caller 'signal-watch', got %q", gotCaller)
	}
	if gotIdemHeader != "idem-001" {
		t.Fatalf("expected Idempotency-Key header 'idem-001', got %q", gotIdemHeader)
	}
	if gotEnvelope.PluginID != "obsidian-vault" || gotEnvelope.ActionOrPath != "/api/v1/bindings" || gotEnvelope.Method != "POST" {
		t.Fatalf("unexpected envelope routing: %+v", gotEnvelope)
	}
	if gotEnvelope.ContentType != "application/json" {
		t.Fatalf("expected contentType application/json, got %q", gotEnvelope.ContentType)
	}
	if gotEnvelope.Headers[HeaderIdempotencyKey] != "idem-001" || gotEnvelope.Headers["X-Custom"] != "v1" {
		t.Fatalf("unexpected forwarded headers: %+v", gotEnvelope.Headers)
	}
	if gotEnvelope.MaxRetries != 2 || gotEnvelope.CallerAuth != "plugin" {
		t.Fatalf("unexpected envelope options: %+v", gotEnvelope)
	}
	// Verify payload is serialized as a JSON string
	var inner map[string]any
	if err := json.Unmarshal([]byte(gotEnvelope.Payload), &inner); err != nil {
		t.Fatalf("envelope.Payload is not valid JSON string: %q (%v)", gotEnvelope.Payload, err)
	}
	if inner["vaultId"] != "vlt_main" || inner["targetSubdir"] != "SignalWatch" {
		t.Fatalf("unexpected inner payload: %+v", inner)
	}
}

func TestPluginInvokeClient_HostProxyFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(PluginInvokeResponse{
			Success:    false,
			StatusCode: http.StatusForbidden,
			Error:      "caller not in allowedCallers",
		})
	}))
	defer srv.Close()

	cli := NewPluginInvokeClient(srv.URL, "sec-xyz", "signal-watch", 5*time.Second)
	_, err := cli.Invoke(context.Background(), "obsidian-vault", "/api/v1/bindings", nil, nil)
	if err == nil {
		t.Fatal("expected error on 403 response")
	}
	var invokeErr *PluginInvokeError
	if !errors.As(err, &invokeErr) {
		t.Fatalf("expected *PluginInvokeError, got %T: %v", err, err)
	}
	if invokeErr.StatusCode != http.StatusForbidden || !strings.Contains(invokeErr.Message, "allowedCallers") {
		t.Fatalf("unexpected PluginInvokeError: %+v", invokeErr)
	}
}

func TestPluginInvokeClient_DirectMode(t *testing.T) {
	var gotAuth string
	var gotIdem string
	var gotPath string
	var gotBody map[string]string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotIdem = r.Header.Get(HeaderIdempotencyKey)
		gotPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"synced"}`))
	}))
	defer srv.Close()

	cli := &PluginInvokeClient{
		DirectBaseURL: srv.URL,
		BearerToken:   "lwt_obs_secret",
		HTTPClient:    &http.Client{Timeout: 5 * time.Second},
	}

	var out struct {
		Status string `json:"status"`
	}
	_, err := cli.InvokeDirectJSON(context.Background(), srv.URL, http.MethodPost, "/api/v1/obsidian-binding/pull-diff", map[string]string{
		"slotId": "default",
	}, &out, &InvokeOptions{
		IdempotencyKey: "direct-idem-1",
	})
	if err != nil {
		t.Fatalf("InvokeDirectJSON failed: %v", err)
	}
	if out.Status != "synced" {
		t.Fatalf("unexpected status: %+v", out)
	}
	if gotPath != "/api/v1/obsidian-binding/pull-diff" {
		t.Fatalf("unexpected path: %q", gotPath)
	}
	if gotAuth != "Bearer lwt_obs_secret" {
		t.Fatalf("unexpected Authorization header: %q", gotAuth)
	}
	if gotIdem != "direct-idem-1" {
		t.Fatalf("unexpected Idempotency-Key: %q", gotIdem)
	}
	if gotBody["slotId"] != "default" {
		t.Fatalf("unexpected body: %+v", gotBody)
	}
}

func TestPluginInvokeClient_Timeout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cli := NewPluginInvokeClient(srv.URL, "sec", "test-plugin", 5*time.Second)
	_, err := cli.Invoke(context.Background(), "obsidian-vault", "/health", nil, &InvokeOptions{
		Timeout: 30 * time.Millisecond,
	})
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if !errors.Is(err, context.DeadlineExceeded) && !strings.Contains(err.Error(), "deadline") {
		t.Fatalf("expected deadline exceeded error, got: %v", err)
	}
}

func TestNewPluginInvokeClientFromEnv(t *testing.T) {
	t.Setenv("LWT_HOST_INTERNAL_URL", "http://127.0.0.1:5272/")
	t.Setenv("LWT_INTERNAL_SECRET", "env-secret")
	t.Setenv("LWT_PLUGIN_ID", "env-plugin")

	cli := NewPluginInvokeClientFromEnv("")
	if !cli.Enabled() {
		t.Fatal("expected client to be enabled")
	}
	if cli.HostURL != "http://127.0.0.1:5272" {
		t.Fatalf("unexpected HostURL: %q", cli.HostURL)
	}
	if cli.InternalSecret != "env-secret" {
		t.Fatalf("unexpected InternalSecret: %q", cli.InternalSecret)
	}
	if cli.CallerPlugin != "env-plugin" {
		t.Fatalf("unexpected CallerPlugin: %q", cli.CallerPlugin)
	}
}
