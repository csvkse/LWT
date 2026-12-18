package interop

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

const testSecret = "synthetic-internal-secret-for-tests"

type testGateway struct {
	calls []gatewayCall
}

type gatewayCall struct {
	Path        string
	ContentType string
	Secret      string
	Envelope    invokeEnvelope
}

func startGateway(t *testing.T, respond func(w http.ResponseWriter, r *http.Request, env invokeEnvelope)) (*testGateway, *httptest.Server) {
	t.Helper()
	g := &testGateway{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != invokePath {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get(secretHeader) != testSecret {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"INTEROP_UNAUTHORIZED","message":"bad secret"}}`))
			return
		}
		var env invokeEnvelope
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		g.calls = append(g.calls, gatewayCall{
			Path:        r.URL.Path,
			ContentType: r.Header.Get("Content-Type"),
			Secret:      r.Header.Get(secretHeader),
			Envelope:    env,
		})
		respond(w, r, env)
	}))
	t.Cleanup(srv.Close)
	return g, srv
}

func writeEnvelope(w http.ResponseWriter, status int, success bool, effectiveStatus int, output, errText string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(invokeResponse{
		Success: success, StatusCode: effectiveStatus, Output: output, Error: errText,
	})
}

func TestInvokeCarriesSecretAndEnvelope(t *testing.T) {
	g, srv := startGateway(t, func(w http.ResponseWriter, r *http.Request, env invokeEnvelope) {
		writeEnvelope(w, http.StatusOK, true, http.StatusOK, `{"ok":true}`, "")
	})
	client := &Client{BaseURL: srv.URL + "/", Secret: testSecret, HTTP: srv.Client()}

	res, err := client.Invoke(context.Background(), TargetUIAssistant, "/api/internal/integration/status", nil)
	if err != nil {
		t.Fatalf("Invoke: %v", err)
	}
	if res.StatusCode != http.StatusOK || res.Output != `{"ok":true}` {
		t.Fatalf("unexpected result: %+v", res)
	}
	if len(g.calls) != 1 {
		t.Fatalf("gateway calls = %d, want 1", len(g.calls))
	}
	call := g.calls[0]
	if call.Path != invokePath || call.ContentType != contentTypeJSON || call.Secret != testSecret {
		t.Fatalf("unexpected request metadata: %+v", call)
	}
	if call.Envelope.PluginID != TargetUIAssistant ||
		call.Envelope.ActionOrPath != "api/internal/integration/status" ||
		call.Envelope.Payload != "{}" ||
		call.Envelope.ContentType != contentTypeJSON {
		t.Fatalf("unexpected envelope: %+v", call.Envelope)
	}
}

func TestClientEndpointMethods(t *testing.T) {
	outputs := map[string]string{
		pathStatus: `{"ok":true,"plugin":"ui-assistant","version":"1.2.3","model":{"provider":"openai-compatible","baseUrl":"https://example.com/v1","model":"synthetic-model","contextWindow":128000,"hasKey":true},"mcp":{"serverCount":1,"toolCount":2}}`,
		pathModelApply: `{"provider":"openai-compatible","baseUrl":"https://example.com/v1","model":"synthetic-model","hasKey":true,"revision":"rev-1","applied":true}`,
		pathModelRest:  `{"ok":true,"restored":true}`,
		pathMCPSync:    `{"ok":true,"revision":"sha256:demo","saved":1,"servers":[{"id":"srv-a","status":"connected","toolCount":2}],"toolCount":2}`,
		pathMCPRefresh: `{"ok":true,"revision":"sha256:demo","unchanged":false,"servers":[],"toolCount":1}`,
		pathMCPClear:   `{"ok":true,"removed":2}`,
	}
	g, srv := startGateway(t, func(w http.ResponseWriter, r *http.Request, env invokeEnvelope) {
		output, ok := outputs[env.ActionOrPath]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		writeEnvelope(w, http.StatusOK, true, http.StatusOK, output, "")
	})
	client := &Client{BaseURL: srv.URL, Secret: testSecret, HTTP: srv.Client()}
	ctx := context.Background()

	status, err := client.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if !status.OK || status.Plugin != "ui-assistant" || status.Version != "1.2.3" ||
		status.Model.Model != "synthetic-model" || status.MCP.ToolCount != 2 {
		t.Fatalf("unexpected status: %+v", status)
	}

	model, err := client.ApplyModel(ctx, ApplyModelRequest{
		ProfileID: "ui-gw", BaseURL: "https://example.com/v1", Model: "synthetic-model",
		ContextWindow: 128000, APIKey: "synthetic-key-for-tests",
	})
	if err != nil {
		t.Fatalf("ApplyModel: %v", err)
	}
	if !model.Applied || model.Revision != "rev-1" || !model.HasKey {
		t.Fatalf("unexpected apply response: %+v", model)
	}

	restore, err := client.RestoreModel(ctx)
	if err != nil {
		t.Fatalf("RestoreModel: %v", err)
	}
	if !restore.OK || !restore.Restored {
		t.Fatalf("unexpected restore response: %+v", restore)
	}

	syncResp, err := client.SyncMCP(ctx, MCPSyncRequest{
		Revision: "sha256:demo",
		Servers: []MCPServer{{
			ID: "srv-a", Name: "Srv A", Transport: "stdio", Command: "npx",
			Args: []string{"-y", "demo"}, Env: map[string]string{"DEMO_TOKEN": "synthetic-token"},
		}},
	})
	if err != nil {
		t.Fatalf("SyncMCP: %v", err)
	}
	if !syncResp.OK || syncResp.Saved != 1 || syncResp.ToolCount != 2 || len(syncResp.Servers) != 1 {
		t.Fatalf("unexpected sync response: %+v", syncResp)
	}

	refresh, err := client.RefreshMCP(ctx)
	if err != nil {
		t.Fatalf("RefreshMCP: %v", err)
	}
	if !refresh.OK || refresh.ToolCount != 1 {
		t.Fatalf("unexpected refresh response: %+v", refresh)
	}

	cleared, err := client.ClearMCP(ctx)
	if err != nil {
		t.Fatalf("ClearMCP: %v", err)
	}
	if !cleared.OK || cleared.Removed != 2 {
		t.Fatalf("unexpected clear response: %+v", cleared)
	}

	if len(g.calls) != 6 {
		t.Fatalf("gateway calls = %d, want 6", len(g.calls))
	}
	paths := make([]string, 0, len(g.calls))
	byPath := map[string]gatewayCall{}
	for _, call := range g.calls {
		paths = append(paths, call.Envelope.ActionOrPath)
		byPath[call.Envelope.ActionOrPath] = call
	}
	for _, want := range []string{pathStatus, pathModelApply, pathModelRest, pathMCPSync, pathMCPRefresh, pathMCPClear} {
		if _, ok := byPath[want]; !ok {
			t.Fatalf("missing call %s in %v", want, paths)
		}
	}

	var applyPayload ApplyModelRequest
	if err := json.Unmarshal([]byte(byPath[pathModelApply].Envelope.Payload), &applyPayload); err != nil {
		t.Fatal(err)
	}
	if applyPayload.Source != SourceAgentsHub || applyPayload.Provider != "openai-compatible" ||
		applyPayload.ProfileID != "ui-gw" || applyPayload.APIKey != "synthetic-key-for-tests" ||
		applyPayload.ContextWindow != 128000 || applyPayload.ClearKey {
		t.Fatalf("unexpected apply payload: %+v", applyPayload)
	}

	for _, path := range []string{pathModelRest, pathMCPRefresh, pathMCPClear} {
		var payload map[string]string
		if err := json.Unmarshal([]byte(byPath[path].Envelope.Payload), &payload); err != nil {
			t.Fatal(err)
		}
		if payload["source"] != SourceAgentsHub {
			t.Fatalf("%s payload source = %q", path, payload["source"])
		}
	}

	var syncPayload map[string]any
	if err := json.Unmarshal([]byte(byPath[pathMCPSync].Envelope.Payload), &syncPayload); err != nil {
		t.Fatal(err)
	}
	if syncPayload["source"] != SourceAgentsHub || syncPayload["revision"] != "sha256:demo" {
		t.Fatalf("unexpected sync payload: %v", syncPayload)
	}

	// SyncMCP with nil servers sends an explicit empty array.
	if _, err := client.SyncMCP(ctx, MCPSyncRequest{}); err != nil {
		t.Fatalf("SyncMCP empty: %v", err)
	}
	last := g.calls[len(g.calls)-1]
	if !strings.Contains(last.Envelope.Payload, `"servers":[]`) {
		t.Fatalf("empty sync payload = %s, want servers:[]", last.Envelope.Payload)
	}
}

func TestInvokeErrorMapping(t *testing.T) {
	tests := []struct {
		name       string
		respond    func(http.ResponseWriter, *http.Request, invokeEnvelope)
		wantCode   string
		wantStatus int
		wantMsg    string
	}{
		{
			name: "gateway non-2xx typed error",
			respond: func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"INTEROP_UNAUTHORIZED","message":"bad secret"}}`))
			},
			wantCode: CodeUnauthorized, wantStatus: http.StatusUnauthorized, wantMsg: "bad secret",
		},
		{
			name: "gateway non-2xx plain error",
			respond: func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte("synthetic-plain-upstream-body"))
			},
			wantCode: CodeFailed, wantStatus: http.StatusInternalServerError, wantMsg: "宿主互调网关返回错误",
		},
		{
			name: "envelope target error output",
			respond: func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
				writeEnvelope(w, http.StatusOK, false, http.StatusBadGateway,
					`{"error":{"code":"INTEROP_UNAVAILABLE","message":"target offline"}}`, "")
			},
			wantCode: CodeUnavailable, wantStatus: http.StatusBadGateway, wantMsg: "target offline",
		},
		{
			name: "envelope error field",
			respond: func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
				writeEnvelope(w, http.StatusOK, false, http.StatusInternalServerError, "", "target failed")
			},
			wantCode: CodeFailed, wantStatus: http.StatusInternalServerError, wantMsg: "target failed",
		},
		{
			name: "invalid envelope json",
			respond: func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("not-json"))
			},
			wantCode: CodeBadResponse, wantStatus: http.StatusOK, wantMsg: "不是有效 JSON",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, srv := startGateway(t, tc.respond)
			client := &Client{BaseURL: srv.URL, Secret: testSecret, HTTP: srv.Client()}
			_, err := client.Invoke(context.Background(), TargetUIAssistant, pathStatus, struct{}{})
			var ie *IntegrationError
			if !errors.As(err, &ie) {
				t.Fatalf("err = %v, want *IntegrationError", err)
			}
			if ie.Code != tc.wantCode || ie.Status != tc.wantStatus || !strings.Contains(ie.Message, tc.wantMsg) {
				t.Fatalf("err = %+v, want code=%s status=%d msg~%q", ie, tc.wantCode, tc.wantStatus, tc.wantMsg)
			}
			if tc.wantCode == CodeFailed && tc.name == "gateway non-2xx plain error" &&
				strings.Contains(ie.Message, "synthetic-plain-upstream-body") {
				t.Fatalf("gateway body leaked into error message: %q", ie.Message)
			}
		})
	}
}

func TestInvokeResponseSizeLimit(t *testing.T) {
	_, srv := startGateway(t, func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(strings.Repeat("x", maxResponseBytes+16)))
	})
	client := &Client{BaseURL: srv.URL, Secret: testSecret, HTTP: srv.Client()}
	_, err := client.Invoke(context.Background(), TargetUIAssistant, pathStatus, struct{}{})
	if !IsCode(err, CodeTooLarge) {
		t.Fatalf("err = %v, want %s", err, CodeTooLarge)
	}
}

func TestInvokeDecodeBadTargetOutput(t *testing.T) {
	_, srv := startGateway(t, func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
		writeEnvelope(w, http.StatusOK, true, http.StatusOK, "not-json", "")
	})
	client := &Client{BaseURL: srv.URL, Secret: testSecret, HTTP: srv.Client()}
	if _, err := client.Status(context.Background()); !IsCode(err, CodeBadResponse) {
		t.Fatalf("Status err = %v, want %s", err, CodeBadResponse)
	}
}

func TestInvokeErrorMessageBounded(t *testing.T) {
	longMessage := strings.Repeat("e", maxErrorMessageBytes+100)
	_, srv := startGateway(t, func(w http.ResponseWriter, _ *http.Request, _ invokeEnvelope) {
		w.WriteHeader(http.StatusInternalServerError)
		body, _ := json.Marshal(map[string]any{
			"error": map[string]string{"code": "SYNTHETIC_CODE", "message": longMessage},
		})
		_, _ = w.Write(body)
	})
	client := &Client{BaseURL: srv.URL, Secret: testSecret, HTTP: srv.Client()}
	_, err := client.Invoke(context.Background(), TargetUIAssistant, pathStatus, struct{}{})
	var ie *IntegrationError
	if !errors.As(err, &ie) {
		t.Fatalf("err = %v, want *IntegrationError", err)
	}
	if ie.Code != "SYNTHETIC_CODE" || len(ie.Message) != maxErrorMessageBytes {
		t.Fatalf("err = %+v, message len=%d", ie, len(ie.Message))
	}
}

func TestInvokeConfigurationAndTransportErrors(t *testing.T) {
	if _, err := (*Client)(nil).Invoke(context.Background(), TargetUIAssistant, pathStatus, nil); !IsCode(err, CodeNotConfigured) {
		t.Fatalf("nil client err = %v", err)
	}
	client := &Client{BaseURL: "https://api.example.com", Secret: testSecret}
	if _, err := client.Invoke(context.Background(), TargetUIAssistant, pathStatus, nil); !IsCode(err, CodeNotConfigured) {
		t.Fatalf("non-loopback err = %v", err)
	}
	client = &Client{BaseURL: "http://localhost:1", Secret: testSecret}
	if _, err := client.Invoke(context.Background(), TargetUIAssistant, "", nil); !IsCode(err, CodeFailed) {
		t.Fatalf("empty path err = %v", err)
	}
	badJSON := &Client{BaseURL: "http://localhost:1", Secret: testSecret}
	if _, err := badJSON.Invoke(context.Background(), TargetUIAssistant, pathStatus, make(chan int)); !IsCode(err, CodeFailed) {
		t.Fatalf("unmarshalable payload err = %v", err)
	}

	t.Setenv("LWT_HOST_INTERNAL_URL", "")
	t.Setenv("LWT_HOST_INTERNAL_PORT", "")
	t.Setenv("LWT_INTERNAL_SECRET", "")
	if _, err := NewFromEnv(); !IsCode(err, CodeNotConfigured) {
		t.Fatalf("NewFromEnv missing err = %v", err)
	}
	t.Setenv("LWT_HOST_INTERNAL_URL", "ftp://localhost:1234")
	t.Setenv("LWT_INTERNAL_SECRET", testSecret)
	if _, err := NewFromEnv(); !IsCode(err, CodeNotConfigured) {
		t.Fatalf("NewFromEnv bad scheme err = %v", err)
	}
	t.Setenv("LWT_HOST_INTERNAL_URL", "http://localhost:1234")
	fromEnv, err := NewFromEnv()
	if err != nil || fromEnv.BaseURL != "http://localhost:1234" || fromEnv.Secret != testSecret {
		t.Fatalf("NewFromEnv valid = %+v, %v", fromEnv, err)
	}
	t.Setenv("LWT_HOST_INTERNAL_URL", "")
	t.Setenv("LWT_HOST_INTERNAL_PORT", "1234")
	if fallback, err := NewFromEnv(); err != nil || !strings.HasPrefix(fallback.BaseURL, "http://") || !strings.HasSuffix(fallback.BaseURL, ":1234") {
		t.Fatalf("NewFromEnv port fallback = %+v, %v", fallback, err)
	}

	deadline := &Client{
		BaseURL: "http://localhost:1", Secret: testSecret,
		HTTP: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return nil, context.DeadlineExceeded
		})},
	}
	_, err = deadline.Invoke(context.Background(), TargetUIAssistant, pathStatus, nil)
	if !IsCode(err, CodeUnavailable) || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("deadline err = %v", err)
	}
	unreachable := &Client{
		BaseURL: "http://localhost:1", Secret: testSecret,
		HTTP: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return nil, errors.New("connection refused")
		})},
	}
	if _, err := unreachable.Invoke(context.Background(), TargetUIAssistant, pathStatus, nil); !IsCode(err, CodeUnavailable) {
		t.Fatalf("transport err = %v", err)
	}
}

func TestInvokeUsesDefaultTimeoutBudget(t *testing.T) {
	var gotDeadline time.Time
	client := &Client{
		BaseURL: "http://localhost:1", Secret: testSecret,
		HTTP: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			gotDeadline, _ = r.Context().Deadline()
			return nil, errors.New("stop")
		})},
	}
	_, _ = client.Status(context.Background())
	if gotDeadline.IsZero() {
		t.Fatal("Status did not apply a timeout")
	}
	if window := time.Until(gotDeadline); window > timeoutStatus || window <= 0 {
		t.Fatalf("Status timeout window = %v, want <= %v", window, timeoutStatus)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
