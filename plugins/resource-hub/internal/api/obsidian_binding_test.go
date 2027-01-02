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

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/download"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func TestObsidianBindingRoutes(t *testing.T) {
	st, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatalf("storage.Open: %v", err)
	}
	defer st.Close()

	if _, err := st.SaveFile(domain.StoredFile{
		ID:       "f_100",
		Title:    "论语注疏",
		Kind:     "export",
		Filename: "lunyu.txt",
		MIME:     "text/plain",
		Size:     128,
		SHA256:   "abcd1234",
	}); err != nil {
		t.Fatalf("SaveFile: %v", err)
	}

	rc := provider.RuntimeContext{Layout: st.Layout()}
	reg := provider.NewRegistry(st, rc)
	searchSvc := search.NewService(reg, st, rc)
	eng := download.NewEngine(st, reg, rc)
	srv := NewServer(st, reg, searchSvc, eng, nil)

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
						ID:             "bind_rh_1",
						SourcePluginID: "resource-hub",
						SlotID:         "library:cards",
						VaultID:        "vault_main",
						TargetSubdir:   "ResourceHub",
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
					ID:             "bind_rh_1",
					SourcePluginID: req.SourcePluginID,
					SlotID:         req.SlotID,
					VaultID:        req.VaultID,
					TargetSubdir:   req.TargetSubdir,
					Strategy:       req.Strategy,
					State:          obsidianbind.StateBound,
				},
			}
		case env.Method == http.MethodPost && env.ActionOrPath == "/api/v1/bindings/bind_rh_1/sync":
			outPayload = obsidianbind.SyncResult{
				BindingID: "bind_rh_1",
				State:     obsidianbind.StateBound,
				Added:     2,
			}
		case env.Method == http.MethodDelete && strings.HasPrefix(env.ActionOrPath, "/api/v1/bindings/bind_rh_1"):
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

	srv.SetObsidianInvokeClient(lwtkit.NewPluginInvokeClient(mockVault.URL, "test-secret", "resource-hub", 5*time.Second))
	handler := srv.Handler()

	// 1. GET /api/v1/obsidian-binding/spec
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/obsidian-binding/spec", nil))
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

	// 2. POST /api/v1/obsidian-binding/bind (supports on_demand_snapshot)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/bind", bytes.NewBufferString(`{"vaultId":"vault_main","strategy":"on_demand_snapshot"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("bind status = %d: %s", rec.Code, rec.Body.String())
	}
	var bindResp obsidianbind.BindResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &bindResp); err != nil || !bindResp.OK || bindResp.Binding.ID != "bind_rh_1" {
		t.Fatalf("unexpected bind response: %s", rec.Body.String())
	}

	// 3. GET /api/v1/obsidian-binding/status
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/obsidian-binding/status", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "bind_rh_1") {
		t.Fatalf("unexpected status response (%d): %s", rec.Code, rec.Body.String())
	}

	// 4. POST /api/v1/obsidian-binding/sync
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/sync", bytes.NewBufferString(`{"bindingId":"bind_rh_1"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("sync status = %d: %s", rec.Code, rec.Body.String())
	}

	// 5. POST /api/v1/obsidian-binding/pull-diff
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/pull-diff", bytes.NewBufferString(`{"slotId":"library:cards"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("pull-diff status = %d: %s", rec.Code, rec.Body.String())
	}
	var pullResp obsidianbind.PullDiffResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &pullResp); err != nil || len(pullResp.Entries) < 2 {
		t.Fatalf("expected >= 2 pull-diff entries, got: %s", rec.Body.String())
	}

	// 6. DELETE /api/v1/obsidian-binding/{id}
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/obsidian-binding/bind_rh_1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("unbind status = %d: %s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 4 {
		t.Fatalf("expected 4 invoke calls, got %d: %v", len(calls), calls)
	}
}
