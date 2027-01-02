package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"lwt/obsidian-vault/internal/binding"
	"lwt/obsidian-vault/internal/service"
	"lwt/obsidian-vault/internal/store"
	"lwt/shared/lwtkit/obsidianbind"
)

type httpTestAdapter struct {
	files map[string]string
}

func (a *httpTestAdapter) Type() string { return "story-studio" }

func (a *httpTestAdapter) Capabilities() obsidianbind.AdapterCapabilities {
	return obsidianbind.AdapterCapabilities{SupportsBiDir: true}
}

func (a *httpTestAdapter) ValidateSource(_ context.Context, _ obsidianbind.BindingSpec) error {
	return nil
}

func (a *httpTestAdapter) Scan(_ context.Context, _ obsidianbind.BindingSpec, _ string) ([]obsidianbind.SourceEntry, string, error) {
	out := make([]obsidianbind.SourceEntry, 0, len(a.files))
	for p, c := range a.files {
		out = append(out, obsidianbind.SourceEntry{
			LogicalPath: p,
			SourceKey:   p,
			Kind:        "markdown",
			ModifiedAt:  time.Now().UTC(),
			Content:     c,
		})
	}
	return out, "c1", nil
}

func (a *httpTestAdapter) RenderMarkdown(_ context.Context, _ obsidianbind.BindingSpec, entry obsidianbind.SourceEntry) ([]byte, error) {
	return []byte(entry.Content), nil
}

func (a *httpTestAdapter) ApplyBack(_ context.Context, _ obsidianbind.BindingSpec, relPath string, content []byte, _ string) error {
	a.files[relPath] = string(content)
	return nil
}

func TestBindingHTTPHandlers(t *testing.T) {
	stateDir := t.TempDir()
	vaultDir := t.TempDir()

	st, err := store.New(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	svc := service.NewVaultService(st)
	defer svc.Close()

	vault, err := svc.RegisterVault("TestVault", vaultDir, false, nil)
	if err != nil {
		t.Fatal(err)
	}

	srv := New(svc)
	adapter := &httpTestAdapter{files: map[string]string{"ch1.md": "base"}}
	srv.BindingRegistry().RegisterAdapter(adapter)

	doJSON := func(method, target string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, target, &buf)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	// 1. POST /api/v1/bindings
	bindReq := obsidianbind.BindRequest{
		IdempotencyKey: "http-idem-1",
		SourcePluginID: "story-studio",
		SlotID:         "novel:1",
		AdapterType:    "story-studio",
		VaultID:        vault.ID,
		TargetSubdir:   "Novels/Star",
		Strategy:       obsidianbind.StrategyBidirIncremental,
		ConflictPolicy: obsidianbind.ConflictManual,
		InitialSync:    true,
	}
	w := doJSON(http.MethodPost, "/api/v1/bindings", bindReq)
	if w.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/bindings: status=%d body=%s", w.Code, w.Body.String())
	}
	var bindResp obsidianbind.BindResponse
	if err := json.Unmarshal(w.Body.Bytes(), &bindResp); err != nil {
		t.Fatal(err)
	}
	bindingID := bindResp.Binding.ID

	// 2. Idempotent replay -> 200 OK
	wReplay := doJSON(http.MethodPost, "/api/v1/bindings", bindReq)
	if wReplay.Code != http.StatusOK {
		t.Fatalf("idempotent replay: status=%d body=%s", wReplay.Code, wReplay.Body.String())
	}

	// 3. Overlapping subdir -> 409 Conflict
	overlapReq := bindReq
	overlapReq.IdempotencyKey = "http-idem-2"
	overlapReq.TargetSubdir = "Novels/Star/Sub"
	wOverlap := doJSON(http.MethodPost, "/api/v1/bindings", overlapReq)
	if wOverlap.Code != http.StatusConflict {
		t.Fatalf("expected 409 for overlapping subdir, got %d (%s)", wOverlap.Code, wOverlap.Body.String())
	}

	// 4. GET /api/v1/bindings?sourcePlugin=story-studio
	wList := doJSON(http.MethodGet, "/api/v1/bindings?sourcePlugin=story-studio", nil)
	if wList.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/bindings: status=%d", wList.Code)
	}
	var listResp struct {
		OK       bool                         `json:"ok"`
		Bindings []obsidianbind.BindingRecord `json:"bindings"`
		Total    int                          `json:"total"`
	}
	if err := json.Unmarshal(wList.Body.Bytes(), &listResp); err != nil || listResp.Total != 1 {
		t.Fatalf("unexpected list response: %+v (err=%v)", listResp, err)
	}

	// 5. GET /api/v1/bindings/{id}
	wGet := doJSON(http.MethodGet, "/api/v1/bindings/"+bindingID, nil)
	if wGet.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/bindings/{id}: status=%d", wGet.Code)
	}

	// 6. Trigger manual conflict & POST /api/v1/bindings/{id}/sync
	adapter.files["ch1.md"] = "src-v2"
	_ = os.WriteFile(filepath.Join(vaultDir, "Novels", "Star", "ch1.md"), []byte("vault-v2"), 0o644)
	wSync := doJSON(http.MethodPost, "/api/v1/bindings/"+bindingID+"/sync", obsidianbind.SyncRequest{})
	if wSync.Code != http.StatusOK {
		t.Fatalf("POST /sync: status=%d body=%s", wSync.Code, wSync.Body.String())
	}

	// 7. POST /api/v1/bindings/{id}/resolve
	wResolve := doJSON(http.MethodPost, "/api/v1/bindings/"+bindingID+"/resolve", binding.ResolveRequest{
		Policy: obsidianbind.ConflictObsidianWins,
	})
	if wResolve.Code != http.StatusOK {
		t.Fatalf("POST /resolve: status=%d body=%s", wResolve.Code, wResolve.Body.String())
	}
	if adapter.files["ch1.md"] != "vault-v2" {
		t.Fatalf("expected adapter file updated to vault-v2, got %q", adapter.files["ch1.md"])
	}

	// 8. DELETE /api/v1/bindings/{id}
	wDel := doJSON(http.MethodDelete, "/api/v1/bindings/"+bindingID+"?cleanupMode=keep_files", nil)
	if wDel.Code != http.StatusOK {
		t.Fatalf("DELETE /api/v1/bindings/{id}: status=%d body=%s", wDel.Code, wDel.Body.String())
	}
	wGetAfter := doJSON(http.MethodGet, "/api/v1/bindings/"+bindingID, nil)
	if wGetAfter.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after DELETE, got %d", wGetAfter.Code)
	}
}
