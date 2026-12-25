package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/service"
	"linuxwebtool.local/local-tts/internal/store"
)

func TestModelManagementAPIAdminOnly(t *testing.T) {
	onnx := []byte("api-test-model")
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(onnx)
	}))
	defer up.Close()
	sum := sha256.Sum256(onnx)
	cat := model.Catalog{Version: 1, Engine: model.BackendPiper, Entries: []model.CatalogEntry{{
		ID: "api_voice", Version: "1.0.0", Source: "https://example.com/voices", License: "MIT",
		Files: []model.ModelFileSpec{{Name: "api_voice.onnx", URL: up.URL + "/api_voice.onnx", SHA256: hex.EncodeToString(sum[:]), Size: int64(len(onnx))}},
	}}}
	rawCat, _ := json.Marshal(cat)

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(st.Dir(), "catalogs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(st.Dir(), "catalogs", "piper.json"), rawCat, 0o600); err != nil {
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
	caller := map[string]string{"X-LWT-Internal-Secret": testSecret, "X-LWT-Caller-Plugin": "daily-english"}
	admin := map[string]string{"X-LWT-Internal-Secret": testSecret}

	// Anonymous rejected; trusted plugin caller forbidden from management API.
	if code, _ := do("GET", "/api/models", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("anonymous models = %d", code)
	}
	for _, tc := range []struct{ method, path string }{
		{"GET", "/api/models"},
		{"POST", "/api/models/piper/download"},
		{"POST", "/api/models/piper/api_voice/activate"},
		{"POST", "/api/models/piper/api_voice/disable"},
		{"DELETE", "/api/models/piper/api_voice"},
		{"POST", "/api/models/piper/release"},
	} {
		if code, _ := do(tc.method, tc.path, map[string]any{"id": "api_voice"}, caller); code != http.StatusForbidden {
			t.Fatalf("plugin caller %s %s = %d, want 403", tc.method, tc.path, code)
		}
	}
	// Cross-site write rejected.
	csrf := map[string]string{"X-LWT-Internal-Secret": testSecret, "Sec-Fetch-Site": "cross-site"}
	if code, _ := do("POST", "/api/models/piper/download", map[string]any{"id": "api_voice"}, csrf); code != http.StatusForbidden {
		t.Fatalf("csrf download = %d", code)
	}
	// Meta advertises six backends and online/paid split.
	code, raw := do("GET", "/api/meta", nil, caller)
	if code != http.StatusOK {
		t.Fatalf("meta = %d %s", code, raw)
	}
	var meta map[string]any
	_ = json.Unmarshal(raw, &meta)
	if backends, _ := meta["backends"].([]any); len(backends) != 6 {
		t.Fatalf("meta backends = %v", meta["backends"])
	}

	// Admin lifecycle through the HTTP API.
	code, raw = do("GET", "/api/models", nil, admin)
	if code != http.StatusOK {
		t.Fatalf("admin models = %d %s", code, raw)
	}
	var list model.ModelListResponse
	if err := json.Unmarshal(raw, &list); err != nil || len(list.Models[model.BackendPiper]) != 1 || list.Models[model.BackendPiper][0].Installed {
		t.Fatalf("unexpected list: %s", raw)
	}
	// Bad id rejected; unknown id 404.
	if code, _ := do("POST", "/api/models/piper/download", map[string]any{"id": "../evil"}, admin); code != http.StatusBadRequest {
		t.Fatalf("bad id download = %d", code)
	}
	if code, _ := do("POST", "/api/models/piper/download", map[string]any{"id": "missing"}, admin); code != http.StatusNotFound {
		t.Fatalf("unknown id download = %d", code)
	}
	if code, raw = do("POST", "/api/models/piper/download", map[string]any{"id": "api_voice"}, admin); code != http.StatusOK {
		t.Fatalf("download = %d %s", code, raw)
	}
	if code, raw = do("POST", "/api/models/piper/api_voice/activate", nil, admin); code != http.StatusOK {
		t.Fatalf("activate = %d %s", code, raw)
	}
	if svc.Settings().Piper.DefaultVoice != "api_voice" {
		t.Fatalf("activation did not switch default voice")
	}
	if code, _ = do("DELETE", "/api/models/piper/api_voice", nil, admin); code != http.StatusBadRequest {
		t.Fatalf("uninstall active = %d, want 400", code)
	}
	if code, raw = do("POST", "/api/models/piper/api_voice/disable", nil, admin); code != http.StatusOK {
		t.Fatalf("disable = %d %s", code, raw)
	}
	if code, raw = do("DELETE", "/api/models/piper/api_voice", nil, admin); code != http.StatusOK {
		t.Fatalf("uninstall = %d %s", code, raw)
	}
	if code, raw = do("POST", "/api/models/piper/release", nil, admin); code != http.StatusOK {
		t.Fatalf("release = %d %s", code, raw)
	}
	if code, _ := do("POST", "/api/models/azure/release", nil, admin); code != http.StatusBadRequest {
		t.Fatalf("release unmanaged = %d", code)
	}
}
