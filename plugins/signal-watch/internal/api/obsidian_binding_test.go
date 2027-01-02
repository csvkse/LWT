package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"lwt/shared/lwtkit"
	"lwt/shared/lwtkit/obsidianbind"

	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/service"
)

func TestObsidianBindingRoutes(t *testing.T) {
	svc, err := service.New(t.TempDir())
	if err != nil {
		t.Fatalf("service.New: %v", err)
	}
	defer svc.Close()

	now := time.Date(2026, 5, 11, 9, 0, 0, 0, time.UTC)
	if err := svc.Archive().AppendItems([]*model.SignalItem{
		{
			ItemID:      "sig_1",
			Category:    "tech",
			SourceID:    "rss_1",
			Title:       "Go 1.26 Released",
			Summary:     "New Go release highlights",
			PublishedAt: now,
			FetchedAt:   now,
		},
	}); err != nil {
		t.Fatalf("AppendItems: %v", err)
	}

	var mu sync.Mutex
	var calls []string
	mockVault := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var env lwtkit.PluginInvokeRequest
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		mu.Lock()
		calls = append(calls, env.Method+" "+env.PluginID+" "+env.ActionOrPath)
		mu.Unlock()

		var outPayload any
		switch {
		case env.Method == http.MethodGet && strings.HasPrefix(env.ActionOrPath, "/api/v1/bindings"):
			outPayload = map[string]any{
				"bindings": []obsidianbind.BindingRecord{
					{
						ID:             "bind_sw_1",
						SourcePluginID: "signal-watch",
						SlotID:         "archives:all",
						VaultID:        "vault_main",
						TargetSubdir:   "SignalWatch",
						Strategy:       obsidianbind.StrategyMirrorOneWay,
						State:          obsidianbind.StateBound,
					},
				},
			}
		case env.Method == http.MethodPost && env.ActionOrPath == "/api/v1/bindings":
			var req obsidianbind.BindRequest
			_ = json.Unmarshal([]byte(env.Payload), &req)
			outPayload = obsidianbind.BindResponse{
				OK: true,
				Binding: obsidianbind.BindingRecord{
					ID:             "bind_sw_1",
					SourcePluginID: req.SourcePluginID,
					SlotID:         req.SlotID,
					VaultID:        req.VaultID,
					TargetSubdir:   req.TargetSubdir,
					Strategy:       req.Strategy,
					State:          obsidianbind.StateBound,
				},
			}
		case env.Method == http.MethodPost && env.ActionOrPath == "/api/v1/bindings/bind_sw_1/sync":
			outPayload = obsidianbind.SyncResult{
				BindingID: "bind_sw_1",
				State:     obsidianbind.StateBound,
				Added:     1,
			}
		case env.Method == http.MethodDelete && strings.HasPrefix(env.ActionOrPath, "/api/v1/bindings/bind_sw_1"):
			outPayload = map[string]any{"ok": true}
		default:
			http.Error(w, "unexpected path: "+env.ActionOrPath, http.StatusNotFound)
			return
		}
		b, _ := json.Marshal(outPayload)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(lwtkit.PluginInvokeResponse{
			Success:    true,
			StatusCode: http.StatusOK,
			Output:     string(b),
		})
	}))
	defer mockVault.Close()

	client := lwtkit.NewPluginInvokeClient(mockVault.URL, "test-secret", "signal-watch", 5*time.Second)
	router := NewRouterWithInvokeClient(svc, nil, client)

	// 1. GET /api/v1/obsidian-binding/spec
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/obsidian-binding/spec", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("spec status = %d: %s", rec.Code, rec.Body.String())
	}
	var spec obsidianbind.PluginExportSpec
	if err := json.Unmarshal(rec.Body.Bytes(), &spec); err != nil {
		t.Fatalf("decode spec: %v", err)
	}
	if err := spec.Validate(); err != nil {
		t.Fatalf("spec invalid: %v", err)
	}

	// 2. POST /api/v1/obsidian-binding/bind
	bindBody := `{"vaultId":"vault_main","targetSubdir":"SignalWatch","strategy":"mirror_one_way"}`
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/bind", bytes.NewBufferString(bindBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("bind status = %d: %s", rec.Code, rec.Body.String())
	}
	var bindResp obsidianbind.BindResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &bindResp); err != nil || !bindResp.OK || bindResp.Binding.ID != "bind_sw_1" {
		t.Fatalf("unexpected bind response: %s", rec.Body.String())
	}

	// 3. GET /api/v1/obsidian-binding/status
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/obsidian-binding/status", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "bind_sw_1") {
		t.Fatalf("unexpected status response (%d): %s", rec.Code, rec.Body.String())
	}

	// 4. POST /api/v1/obsidian-binding/sync
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/sync", bytes.NewBufferString(`{"bindingId":"bind_sw_1"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("sync status = %d: %s", rec.Code, rec.Body.String())
	}
	var syncRes obsidianbind.SyncResult
	if err := json.Unmarshal(rec.Body.Bytes(), &syncRes); err != nil || syncRes.Added != 1 {
		t.Fatalf("unexpected sync result: %s", rec.Body.String())
	}

	// 5. POST /api/v1/obsidian-binding/pull-diff
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/pull-diff", bytes.NewBufferString(`{"slotId":"archives:all"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("pull-diff status = %d: %s", rec.Code, rec.Body.String())
	}
	var pullResp obsidianbind.PullDiffResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &pullResp); err != nil || len(pullResp.Entries) == 0 {
		t.Fatalf("expected non-empty pull-diff entries, got: %s", rec.Body.String())
	}

	// 6. DELETE /api/v1/obsidian-binding/{id}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/obsidian-binding/bind_sw_1?cleanupMode=keep_files", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("unbind status = %d: %s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 4 {
		t.Fatalf("expected 4 invoke calls (bind, status, sync, delete), got %d: %v", len(calls), calls)
	}
}
