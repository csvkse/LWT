package notify

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"lwt/shared/lwtkit"
)

func TestClientSendAlertUsesPayloadString(t *testing.T) {
	var rawReq map[string]any
	var gotSecret string
	var gotCaller string
	var gotIdem string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/Plugins/Invoke" {
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
		gotSecret = r.Header.Get(lwtkit.HeaderInternalSecret)
		gotCaller = r.Header.Get(lwtkit.HeaderCallerPlugin)
		gotIdem = r.Header.Get(lwtkit.HeaderIdempotencyKey)

		if err := json.NewDecoder(r.Body).Decode(&rawReq); err != nil {
			t.Errorf("decode invoke request: %v", err)
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(lwtkit.PluginInvokeResponse{
			Success:    true,
			StatusCode: http.StatusOK,
			Output:     `{"ok":true}`,
		})
	}))
	defer srv.Close()

	t.Setenv("LWT_HOST_INTERNAL_URL", srv.URL)
	t.Setenv("LWT_INTERNAL_SECRET", "test-secret")

	cli := NewClient()
	rec := cli.SendAlert(context.Background(), "dedupe-42", "high", "Spike Detected", "Signal surge")
	if !rec.Delivered || rec.Error != "" {
		t.Fatalf("expected delivered alert, got: %+v", rec)
	}
	if gotSecret != "test-secret" {
		t.Fatalf("expected X-LWT-Internal-Secret=test-secret, got %q", gotSecret)
	}
	if gotCaller != "signal-watch" {
		t.Fatalf("expected X-LWT-Caller-Plugin=signal-watch, got %q", gotCaller)
	}
	if gotIdem != "dedupe-42" {
		t.Fatalf("expected Idempotency-Key=dedupe-42, got %q", gotIdem)
	}
	if _, hasBody := rawReq["body"]; hasBody {
		t.Fatalf("request must NOT contain legacy 'body' field: %+v", rawReq)
	}
	payloadStr, ok := rawReq["payload"].(string)
	if !ok || payloadStr == "" {
		t.Fatalf("expected 'payload' to be a non-empty JSON string, got: %#v", rawReq["payload"])
	}
	var inner map[string]any
	if err := json.Unmarshal([]byte(payloadStr), &inner); err != nil {
		t.Fatalf("unmarshal payload string: %v", err)
	}
	if inner["source"] != "signal-watch" || inner["severity"] != "high" || inner["dedupeKey"] != "dedupe-42" {
		t.Fatalf("unexpected inner notify payload: %+v", inner)
	}

	hist := cli.ListHistory(10)
	if len(hist) != 1 || hist[0].DedupeKey != "dedupe-42" {
		t.Fatalf("unexpected history: %+v", hist)
	}
}

func TestClientSendAlertWithoutSecret(t *testing.T) {
	t.Setenv("LWT_INTERNAL_SECRET", "")
	cli := NewClient()
	rec := cli.SendAlert(context.Background(), "k1", "low", "t", "m")
	if rec.Delivered {
		t.Fatalf("expected Delivered=false when secret is empty")
	}
	if rec.Error == "" {
		t.Fatalf("expected informative error when secret is empty")
	}
}
