package service

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/local-tts/internal/model"
)

func TestSettingsRejectArbitraryCommandsAndDirs(t *testing.T) {
	e := newEnv(t, nil)
	bad := []model.SettingsPatch{
		{Piper: &model.PiperPatch{Binary: ptr("/bin/sh")}},
		{Piper: &model.PiperPatch{Binary: ptr("./evil")}},
		{Piper: &model.PiperPatch{Binary: ptr("piper --flag")}},
		{Piper: &model.PiperPatch{ModelDir: ptr("/etc")}},
		{Piper: &model.PiperPatch{ModelDir: ptr(filepath.Join(e.dir, "other"))}},
		{Kokoro: &model.KokoroPatch{Python: ptr("/usr/bin/python3")}},
		{Kokoro: &model.KokoroPatch{ModelDir: ptr("/tmp")}},
		{EdgeTTS: &model.EdgeTTSPatch{Binary: ptr("/usr/local/bin/edge-tts")}},
		{EdgeTTS: &model.EdgeTTSPatch{FFmpeg: ptr("/usr/bin/ffmpeg")}},
		{EdgeTTS: &model.EdgeTTSPatch{AllowFallback: ptr(true)}},
		// Bare names outside each engine's fixed whitelist are rejected too.
		{Piper: &model.PiperPatch{Binary: ptr("sh")}},
		{Piper: &model.PiperPatch{Binary: ptr("python3")}},
		{Kokoro: &model.KokoroPatch{Python: ptr("sh")}},
		{Kokoro: &model.KokoroPatch{Python: ptr("bash")}},
		{EdgeTTS: &model.EdgeTTSPatch{Binary: ptr("curl")}},
		{EdgeTTS: &model.EdgeTTSPatch{FFmpeg: ptr("sh")}},
	}
	for i, p := range bad {
		if _, _, err := e.svc.UpdateSettings(p); err == nil {
			t.Fatalf("bad patch %d accepted: %+v", i, p)
		}
	}
	// Bare command names and the plugin-private model dirs remain accepted.
	privPiper := filepath.Join(e.dir, "models")
	privKokoro := filepath.Join(e.dir, "kokoro", "models")
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{
		Piper:   &model.PiperPatch{Binary: ptr("piper"), ModelDir: ptr(privPiper)},
		Kokoro:  &model.KokoroPatch{Python: ptr("python3"), ModelDir: ptr(privKokoro)},
		EdgeTTS: &model.EdgeTTSPatch{Binary: ptr("edge-tts"), FFmpeg: ptr("ffmpeg")},
	}); err != nil {
		t.Fatalf("valid commands rejected: %v", err)
	}
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{Kokoro: &model.KokoroPatch{Python: ptr("python")}}); err != nil {
		t.Fatalf("whitelisted python alias rejected: %v", err)
	}
}

func TestEdgeFallbackRequiresExplicitConsentAndNeverPaid(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	// Online + edge enabled, but fallback consent not granted: edge cannot join order.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{
		OnlineEnabled: ptr(true),
		EdgeTTS:       &model.EdgeTTSPatch{Enabled: ptr(true)},
	}); err != nil {
		t.Fatal(err)
	}
	order := []string{model.BackendPiper, model.BackendEdgeTTS}
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{FallbackOrder: &order}); err == nil {
		t.Fatalf("edge joined fallback order without explicit fallback consent")
	}
	// Without consent, piper failure must not call edge.
	e.engines[model.BackendPiper].err = &model.BackendError{Message: "piper down"}
	e.engines[model.BackendKokoro].err = &model.BackendError{Message: "kokoro down"}
	e.engines[model.BackendLocalOpen].err = &model.BackendError{Message: "local down"}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "no edge fallback", Voice: "v1"}); err == nil {
		t.Fatalf("expected error")
	}
	if e.engines[model.BackendEdgeTTS].callCount() != 0 {
		t.Fatalf("edge called without fallback consent")
	}
	// Granting fallback consent allows edge in the order and in fallback.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{
		EdgeTTS:       &model.EdgeTTSPatch{AllowFallback: ptr(true)},
		FallbackOrder: &order,
	}); err != nil {
		t.Fatalf("explicit edge fallback rejected: %v", err)
	}
	meta, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "edge fallback ok", Voice: "v1"})
	if err != nil || meta.Backend != model.BackendEdgeTTS || meta.FallbackFrom != model.BackendPiper {
		t.Fatalf("edge fallback failed: %+v err=%v", meta, err)
	}
	// Paid backends may be listed only with online consent, but are never
	// invoked implicitly; without online consent listing them is rejected.
	paid := []string{model.BackendPiper, model.BackendOpenAI, model.BackendAzure}
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{OnlineEnabled: ptr(false), FallbackOrder: &paid}); err == nil {
		t.Fatalf("paid backend listed while online disabled")
	}
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{FallbackOrder: &paid}); err != nil {
		t.Fatalf("online-listed paid order rejected: %v", err)
	}
	e.engines[model.BackendPiper].err = &model.BackendError{Message: "piper down"}
	e.engines[model.BackendKokoro].err = &model.BackendError{Message: "kokoro down"}
	e.engines[model.BackendLocalOpen].err = &model.BackendError{Message: "local down"}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "never paid", Voice: "v1"}); err == nil {
		t.Fatalf("expected error when all local backends fail")
	}
	if e.engines[model.BackendOpenAI].callCount() != 0 || e.engines[model.BackendAzure].callCount() != 0 {
		t.Fatalf("paid backend called as implicit fallback")
	}
	// Disabling edge while it is in the order is rejected (order no longer valid).
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{EdgeTTS: &model.EdgeTTSPatch{Enabled: ptr(false)}}); err == nil {
		t.Fatalf("disabling edge while listed in fallback order accepted")
	}
}

func TestModelDownloadProgressAndCatalogValidation(t *testing.T) {
	e := newEnv(t, func(o *Options) { o.AllowLoopback = true })
	ctx := context.Background()
	// Catalog generator validates id/version and Kokoro needs both .onnx and .bin.
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "a.onnx"), []byte("onnx"), 0o600)
	if _, err := GenerateCatalog(e.dir, model.BackendKokoro, "v1", "1.0", "https://example.com", "", src, []string{"a.onnx"}, "https://example.com"); err == nil {
		t.Fatalf("kokoro catalog without .bin accepted")
	}
	if _, err := GenerateCatalog(e.dir, model.BackendPiper, "../evil", "1.0", "https://example.com", "", src, []string{"a.onnx"}, "https://example.com"); err == nil {
		t.Fatalf("bad catalog id accepted")
	}
	// Uninstall refuses when configured model dir was tampered outside plugin state.
	if _, err := e.svc.UninstallModel(model.BackendPiper, "x"); err == nil {
		t.Fatalf("unexpected error type")
	} else {
		var nf *model.NotFoundError
		if !errors.As(err, &nf) {
			t.Fatalf("expected NotFoundError, got %v", err)
		}
	}
	// Tampered config modelDir blocks model operations.
	e.svc.mu.Lock()
	e.svc.settings.Piper.ModelDir = "/tmp"
	e.svc.mu.Unlock()
	if _, err := e.svc.DownloadModel(ctx, model.BackendPiper, "x"); err == nil || !strings.Contains(err.Error(), "私有目录") {
		t.Fatalf("tampered model dir not rejected: %v", err)
	}
	e.svc.mu.Lock()
	e.svc.settings.Piper.ModelDir = e.svc.st.ModelsDir()
	e.svc.mu.Unlock()
	// Progress snapshot starts empty and Models exposes it.
	list, err := e.svc.Models(ctx)
	if err != nil || list.Download != nil {
		t.Fatalf("unexpected initial progress: %+v err=%v", list.Download, err)
	}
	e.svc.setProgress(model.DownloadProgress{Engine: model.BackendPiper, ID: "m1", State: "downloading", BytesDone: 5, TotalBytes: 10, Percent: 50})
	list, _ = e.svc.Models(ctx)
	if list.Download == nil || list.Download.Percent != 50 || list.Download.State != "downloading" {
		t.Fatalf("progress not exposed: %+v", list.Download)
	}
}
