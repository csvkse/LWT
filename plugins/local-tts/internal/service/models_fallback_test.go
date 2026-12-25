package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/store"
)

func TestFallbackOrderAndPolicy(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	cfg := e.svc.Settings()
	if !cfg.FallbackEnabled || len(cfg.FallbackOrder) != 3 || cfg.FallbackOrder[0] != model.BackendPiper || cfg.FallbackOrder[1] != model.BackendKokoro {
		t.Fatalf("unexpected default fallback: %+v", cfg.FallbackOrder)
	}
	// Piper fails -> falls back to Kokoro.
	e.engines[model.BackendPiper].err = &model.BackendError{Message: "piper down"}
	meta, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "fallback one", Voice: "v1"})
	if err != nil {
		t.Fatalf("fallback synthesize: %v", err)
	}
	if meta.Backend != model.BackendKokoro || meta.FallbackFrom != model.BackendPiper {
		t.Fatalf("unexpected fallback meta: %+v", meta)
	}
	if e.engines[model.BackendPiper].callCount() != 1 || e.engines[model.BackendKokoro].callCount() != 1 {
		t.Fatalf("unexpected call counts")
	}
	// Piper + Kokoro fail -> falls back to local-openai.
	e.engines[model.BackendKokoro].err = &model.BackendError{Message: "kokoro down"}
	meta, err = e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "fallback two", Voice: "v1"})
	if err != nil || meta.Backend != model.BackendLocalOpen || meta.FallbackFrom != model.BackendPiper {
		t.Fatalf("second fallback: %+v err=%v", meta, err)
	}
	// Explicit noFallback stops at the active backend.
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "no fallback", Voice: "v1", NoFallback: true}); err == nil {
		t.Fatalf("noFallback still fell back")
	}
	// Fallback disabled stops at the active backend.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{FallbackEnabled: ptr(false)}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "disabled fallback", Voice: "v1"}); err == nil {
		t.Fatalf("fallback ran while disabled")
	}
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{FallbackEnabled: ptr(true)}); err != nil {
		t.Fatal(err)
	}
	// Online backends cannot be listed while online is disabled.
	for _, order := range [][]string{{model.BackendPiper, model.BackendOpenAI}, {model.BackendPiper, model.BackendEdgeTTS}, {"nope"}, {model.BackendPiper, model.BackendPiper}} {
		if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{FallbackOrder: &order}); err == nil {
			t.Fatalf("bad fallback order accepted: %v", order)
		}
	}
	// Paid backends are never used as implicit fallback even when online is on.
	order := []string{model.BackendPiper, model.BackendOpenAI, model.BackendLocalOpen}
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{OnlineEnabled: ptr(true), FallbackOrder: &order}); err != nil {
		t.Fatalf("online order rejected: %v", err)
	}
	e.engines[model.BackendLocalOpen].err = &model.BackendError{Message: "local down"}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "no paid fallback", Voice: "v1"}); err == nil {
		t.Fatalf("expected error when local backends fail")
	}
	if e.engines[model.BackendOpenAI].callCount() != 0 {
		t.Fatalf("paid backend called as fallback")
	}
	// Explicit online request never degrades to another backend.
	e.engines[model.BackendAzure].err = &model.BackendError{Message: "azure down"}
	before := e.engines[model.BackendPiper].callCount()
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "azure explicit", Backend: model.BackendAzure, NoFallback: false}); err == nil {
		t.Fatalf("explicit online failure silently fell back")
	}
	if e.engines[model.BackendPiper].callCount() != before {
		t.Fatalf("piper called on explicit online failure")
	}
}

func TestEdgeTTSExplicitConsent(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	// Selecting edge-tts without enabling it is refused.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{Backend: ptr(model.BackendEdgeTTS)}); err == nil {
		t.Fatalf("edge backend accepted while disabled")
	}
	// Enabling edge-tts without online consent is refused.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{EdgeTTS: &model.EdgeTTSPatch{Enabled: ptr(true)}}); err == nil {
		t.Fatalf("edge enabled without online consent")
	}
	// Both consents together allow it.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{OnlineEnabled: ptr(true), EdgeTTS: &model.EdgeTTSPatch{Enabled: ptr(true)}, Backend: ptr(model.BackendEdgeTTS)}); err != nil {
		t.Fatalf("edge enable failed: %v", err)
	}
	meta, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "edge hello", Voice: "v1"})
	if err != nil || meta.Backend != model.BackendEdgeTTS {
		t.Fatalf("edge synth: %+v err=%v", meta, err)
	}
	// Disabling edge-tts blocks direct requests with 403-equivalent error.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{EdgeTTS: &model.EdgeTTSPatch{Enabled: ptr(false)}}); err == nil {
		// backend is still edge-tts, so disabling must be rejected or reset
		t.Fatalf("disabling edge while active should be rejected")
	}
	// Status reports online/paid flags for the six backends.
	st := e.svc.Status(ctx)
	if len(st.Backends) != 6 {
		t.Fatalf("expected 6 backends, got %d", len(st.Backends))
	}
	if !st.Backends[model.BackendAzure].Paid || !st.Backends[model.BackendOpenAI].Paid || st.Backends[model.BackendEdgeTTS].Paid || st.Backends[model.BackendKokoro].Online {
		t.Fatalf("unexpected backend flags: %+v", st.Backends)
	}
}

func shaHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func writeTestCatalog(t *testing.T, dir, engine string, cat model.Catalog) {
	t.Helper()
	cdir := filepath.Join(dir, "catalogs")
	if err := os.MkdirAll(cdir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(cat)
	if err := os.WriteFile(filepath.Join(cdir, engine+".json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestModelManagementLifecycle(t *testing.T) {
	e := newEnv(t, func(o *Options) { o.AllowLoopback = true })
	ctx := context.Background()
	onnxData := []byte("fake-onnx-model-bytes")
	jsonData := []byte(`{"audio":{"sample_rate":16000}}`)
	var corruptMode bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/m/model.onnx":
			if corruptMode {
				_, _ = w.Write([]byte("tampered-onnx-model-bytes"))
				return
			}
			_, _ = w.Write(onnxData)
		case "/m/model.onnx.json":
			_, _ = w.Write(jsonData)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	writeTestCatalog(t, e.dir, model.BackendPiper, model.Catalog{
		Version: 1, Engine: model.BackendPiper,
		Entries: []model.CatalogEntry{{
			ID: "en_US-lessac-medium", Version: "1.0.0", Source: "https://example.com/piper-voices", License: "CC-BY 4.0",
			Files: []model.ModelFileSpec{
				{Name: "en_US-lessac-medium.onnx", URL: srv.URL + "/m/model.onnx", SHA256: shaHex(onnxData), Size: int64(len(onnxData))},
				{Name: "en_US-lessac-medium.onnx.json", URL: srv.URL + "/m/model.onnx.json", SHA256: shaHex(jsonData), Size: int64(len(jsonData))},
			},
		}},
	})
	// A manual model and an unrelated file must survive all operations.
	manualDir := filepath.Join(e.dir, "models")
	manualModel := filepath.Join(manualDir, "manual_voice.onnx")
	unrelated := filepath.Join(manualDir, "keep.txt")
	if err := os.WriteFile(manualModel, []byte("manual"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unrelated, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	list, err := e.svc.Models(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Engines) != 2 || list.StorageMaxBytes <= 0 {
		t.Fatalf("unexpected list: %+v", list)
	}
	var entry *model.ModelInfo
	for i := range list.Models[model.BackendPiper] {
		if list.Models[model.BackendPiper][i].ID == "en_US-lessac-medium" {
			entry = &list.Models[model.BackendPiper][i]
		}
	}
	if entry == nil || entry.Installed || entry.Status != "not_installed" {
		t.Fatalf("catalog entry not listed correctly: %+v", list.Models[model.BackendPiper])
	}
	foundManual := false
	for _, m := range list.Models[model.BackendPiper] {
		if m.ID == "manual_voice" && m.Status == "unverified" {
			foundManual = true
		}
	}
	if !foundManual {
		t.Fatalf("manual model not listed: %+v", list.Models[model.BackendPiper])
	}

	// SHA mismatch: download fails and leaves no file behind.
	corruptMode = true
	if _, err := e.svc.DownloadModel(ctx, model.BackendPiper, "en_US-lessac-medium"); err == nil {
		t.Fatalf("tampered download accepted")
	}
	if _, err := os.Stat(filepath.Join(manualDir, "en_US-lessac-medium.onnx")); !os.IsNotExist(err) {
		t.Fatalf("tampered file left on disk")
	}
	// Existing conflicting file is never overwritten.
	if err := os.WriteFile(filepath.Join(manualDir, "en_US-lessac-medium.onnx"), []byte("user-file"), 0o600); err != nil {
		t.Fatal(err)
	}
	corruptMode = false
	if _, err := e.svc.DownloadModel(ctx, model.BackendPiper, "en_US-lessac-medium"); err == nil {
		t.Fatalf("conflicting existing file overwritten")
	}
	if b, _ := os.ReadFile(filepath.Join(manualDir, "en_US-lessac-medium.onnx")); string(b) != "user-file" {
		t.Fatalf("existing file modified")
	}
	_ = os.Remove(filepath.Join(manualDir, "en_US-lessac-medium.onnx"))

	// Successful download.
	info, err := e.svc.DownloadModel(ctx, model.BackendPiper, "en_US-lessac-medium")
	if err != nil || !info.Installed || info.SizeBytes != int64(len(onnxData)+len(jsonData)) {
		t.Fatalf("download: %+v err=%v", info, err)
	}
	st, err := os.Stat(filepath.Join(manualDir, "en_US-lessac-medium.onnx"))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("downloaded file perm/stat: %v %v", st, err)
	}
	// Activate verifies SHA256 and switches Piper default voice.
	act, err := e.svc.ActivateModel(model.BackendPiper, "en_US-lessac-medium")
	if err != nil || !act.Active || !act.Enabled {
		t.Fatalf("activate: %+v err=%v", act, err)
	}
	if got := e.svc.Settings().Piper.DefaultVoice; got != "en_US-lessac-medium" {
		t.Fatalf("default voice not switched: %q", got)
	}
	// Active model cannot be uninstalled.
	if _, err := e.svc.UninstallModel(model.BackendPiper, "en_US-lessac-medium"); err == nil {
		t.Fatalf("active model uninstalled")
	}
	// Corrupting the file after install blocks activation.
	if err := os.WriteFile(filepath.Join(manualDir, "en_US-lessac-medium.onnx"), []byte("corrupted-later"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.DisableModel(model.BackendPiper, "en_US-lessac-medium"); err != nil {
		t.Fatalf("disable: %v", err)
	}
	if got := e.svc.Settings().Piper.DefaultVoice; got != "" {
		t.Fatalf("default voice not cleared: %q", got)
	}
	if _, err := e.svc.ActivateModel(model.BackendPiper, "en_US-lessac-medium"); err == nil {
		t.Fatalf("corrupted model activated")
	}
	// Uninstall removes only catalog files.
	if _, err := e.svc.UninstallModel(model.BackendPiper, "en_US-lessac-medium"); err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	for _, f := range []string{"en_US-lessac-medium.onnx", "en_US-lessac-medium.onnx.json"} {
		if _, err := os.Stat(filepath.Join(manualDir, f)); !os.IsNotExist(err) {
			t.Fatalf("file not removed: %s", f)
		}
	}
	if _, err := os.Stat(manualModel); err != nil {
		t.Fatalf("manual model removed")
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Fatalf("unrelated file removed")
	}
	// Unknown model / engine.
	if _, err := e.svc.ActivateModel(model.BackendPiper, "missing"); err == nil {
		t.Fatalf("unknown model activated")
	} else {
		var nf *model.NotFoundError
		if !errors.As(err, &nf) {
			t.Fatalf("expected NotFoundError, got %v", err)
		}
	}
	if _, err := e.svc.DownloadModel(ctx, model.BackendAzure, "x"); err == nil {
		t.Fatalf("unmanaged engine accepted")
	}
	if n, err := e.svc.ReleaseEngine(model.BackendPiper); err != nil || n != 0 {
		t.Fatalf("release: %d %v", n, err)
	}
	// Model state persisted.
	st2, _ := store.New(e.dir)
	svc2, err := New(st2, Options{AllowLoopback: true})
	if err != nil {
		t.Fatal(err)
	}
	if es := svc2.engineState(model.BackendPiper); es.Enabled != nil && len(es.Enabled) != 0 {
		t.Fatalf("disabled state not persisted: %+v", es)
	}
}

func TestKokoroModelManagementAndCatalogValidation(t *testing.T) {
	e := newEnv(t, func(o *Options) { o.AllowLoopback = true })
	ctx := context.Background()
	onnxData := []byte("kokoro-onnx")
	binData := []byte("kokoro-voices")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".onnx") {
			_, _ = w.Write(onnxData)
			return
		}
		_, _ = w.Write(binData)
	}))
	defer srv.Close()
	writeTestCatalog(t, e.dir, model.BackendKokoro, model.Catalog{
		Version: 1, Engine: model.BackendKokoro,
		Entries: []model.CatalogEntry{{
			ID: "v1.0", Version: "1.0.0", Source: "https://example.com/kokoro", License: "Apache-2.0",
			Files: []model.ModelFileSpec{
				{Name: "kokoro-v1.0.onnx", URL: srv.URL + "/kokoro-v1.0.onnx", SHA256: shaHex(onnxData), Size: int64(len(onnxData))},
				{Name: "voices-v1.0.bin", URL: srv.URL + "/voices-v1.0.bin", SHA256: shaHex(binData), Size: int64(len(binData))},
			},
		}},
	})
	if _, err := e.svc.DownloadModel(ctx, model.BackendKokoro, "v1.0"); err != nil {
		t.Fatalf("kokoro download: %v", err)
	}
	act, err := e.svc.ActivateModel(model.BackendKokoro, "v1.0")
	if err != nil || !act.Active {
		t.Fatalf("kokoro activate: %+v err=%v", act, err)
	}
	cfg := e.svc.Settings()
	if cfg.Kokoro.ModelID != "v1.0" || cfg.Kokoro.ModelFile != "kokoro-v1.0.onnx" || cfg.Kokoro.VoicesFile != "voices-v1.0.bin" {
		t.Fatalf("kokoro settings not updated: %+v", cfg.Kokoro)
	}
	// Invalid catalogs are rejected.
	badCatalogs := []model.Catalog{
		{Version: 2, Engine: model.BackendPiper},
		{Version: 1, Engine: model.BackendKokoro},
		{Version: 1, Engine: model.BackendPiper, Entries: []model.CatalogEntry{{ID: "a", Version: "1", Source: "s", Files: []model.ModelFileSpec{{Name: "../evil.onnx", URL: "https://example.com/a", SHA256: strings.Repeat("a", 64), Size: 1}}}}},
		{Version: 1, Engine: model.BackendPiper, Entries: []model.CatalogEntry{{ID: "a", Version: "1", Source: "s", Files: []model.ModelFileSpec{{Name: "a.onnx", URL: "http://example.com/a", SHA256: strings.Repeat("a", 64), Size: 1}}}}},
		{Version: 1, Engine: model.BackendPiper, Entries: []model.CatalogEntry{{ID: "a", Version: "1", Source: "s", Files: []model.ModelFileSpec{{Name: "a.onnx", URL: "https://example.com/a", SHA256: "short", Size: 1}}}}},
		{Version: 1, Engine: model.BackendPiper, Entries: []model.CatalogEntry{{ID: "a", Version: "1", Source: "s", Files: []model.ModelFileSpec{{Name: "a.onnx", URL: "https://example.com/a", SHA256: strings.Repeat("a", 64), Size: -1}}}}},
		{Version: 1, Engine: model.BackendPiper, Entries: []model.CatalogEntry{{ID: "a", Version: "1", Source: "s", Files: []model.ModelFileSpec{{Name: "a.exe", URL: "https://example.com/a", SHA256: strings.Repeat("a", 64), Size: 1}}}}},
	}
	for i, cat := range badCatalogs {
		writeTestCatalog(t, e.dir, model.BackendPiper, cat)
		if _, _, err := LoadCatalog(e.dir, model.BackendPiper); err == nil {
			t.Fatalf("bad catalog %d accepted", i)
		}
	}
}

func TestGenerateCatalogTool(t *testing.T) {
	dir := t.TempDir()
	stDir := filepath.Join(dir, "state")
	if err := os.MkdirAll(stDir, 0o700); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(dir, "src")
	if err := os.MkdirAll(src, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "en_US-test.onnx"), []byte("model"), 0o600); err != nil {
		t.Fatal(err)
	}
	path, err := GenerateCatalog(stDir, model.BackendPiper, "en_US-test", "1.0", "https://example.com/voices", "MIT", src, []string{"en_US-test.onnx"}, "https://example.com/voices")
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	cat, _, err := LoadCatalog(stDir, model.BackendPiper)
	if err != nil || len(cat.Entries) != 2 {
		t.Fatalf("generated catalog invalid: %+v err=%v", cat, err)
	}
	found := false
	for _, e := range cat.Entries {
		if e.ID == "en_US-test" && e.Files[0].SHA256 == shaHex([]byte("model")) {
			found = true
		}
	}
	if !found {
		t.Fatalf("generated entry missing: %+v", cat.Entries)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("catalog file missing: %v", err)
	}
	// Traversal and bad extension rejected.
	if _, err := GenerateCatalog(stDir, model.BackendPiper, "x", "1", "s", "", src, []string{"../evil.onnx"}, ""); err == nil {
		t.Fatalf("traversal accepted")
	}
}
