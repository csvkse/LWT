package service

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/store"
	"linuxwebtool.local/local-tts/internal/tts"
)

func wavBytes(frames int) []byte {
	const sampleRate = 16000
	dataLen := frames * 2
	var buf bytes.Buffer
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataLen))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataLen))
	for i := 0; i < frames; i++ {
		_ = binary.Write(&buf, binary.LittleEndian, int16(500+i))
	}
	return buf.Bytes()
}

type fakeEngine struct {
	name   string
	online bool
	mu     sync.Mutex
	calls  int
	delay  time.Duration
	audio  []byte
	err    error
	block  chan struct{}
}

func (f *fakeEngine) Name() string { return f.name }
func (f *fakeEngine) Online() bool { return f.online }
func (f *fakeEngine) Voices(context.Context) []model.Voice {
	return []model.Voice{{ID: "v1", Label: "Voice 1", Lang: "en-US", Source: f.name}}
}
func (f *fakeEngine) Status(context.Context) model.BackendStatus {
	return model.BackendStatus{Name: f.name, Available: true, Configured: true, Online: f.online, VoiceCount: 1}
}
func (f *fakeEngine) Synthesize(ctx context.Context, text string, opts tts.Options) (tts.Result, error) {
	f.mu.Lock()
	f.calls++
	delay := f.delay
	audio := f.audio
	err := f.err
	block := f.block
	f.mu.Unlock()
	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			return tts.Result{}, ctx.Err()
		}
	}
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return tts.Result{}, ctx.Err()
		}
	}
	if err != nil {
		return tts.Result{}, err
	}
	return tts.Result{Audio: audio, ContentType: "audio/wav", Format: "wav", Voice: opts.Voice, Backend: f.name, DurationMs: 12}, nil
}

func (f *fakeEngine) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

type env struct {
	svc     *Service
	dir     string
	engines map[string]*fakeEngine
}

func newEnv(t *testing.T, tweak func(*Options)) *env {
	t.Helper()
	dir := t.TempDir()
	st, err := store.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	engines := map[string]*fakeEngine{
		model.BackendPiper:     {name: model.BackendPiper, audio: wavBytes(1600)},
		model.BackendKokoro:    {name: model.BackendKokoro, audio: wavBytes(1600)},
		model.BackendLocalOpen: {name: model.BackendLocalOpen, audio: wavBytes(1600)},
		model.BackendEdgeTTS:   {name: model.BackendEdgeTTS, online: true, audio: wavBytes(1600)},
		model.BackendOpenAI:    {name: model.BackendOpenAI, online: true, audio: wavBytes(1600)},
		model.BackendAzure:     {name: model.BackendAzure, online: true, audio: wavBytes(1600)},
	}
	opts := Options{
		Now: func() time.Time { return time.Date(2026, 12, 25, 8, 0, 0, 0, time.UTC) },
		EngineFactory: func(s *Service, backend string) (tts.Engine, error) {
			if e, ok := engines[backend]; ok {
				return e, nil
			}
			return nil, &model.ValidationError{Message: "unknown backend"}
		},
	}
	if tweak != nil {
		tweak(&opts)
	}
	svc, err := New(st, opts)
	if err != nil {
		t.Fatal(err)
	}
	return &env{svc: svc, dir: dir, engines: engines}
}

func ptr[T any](v T) *T { return &v }

func TestDefaultsLocalAndOnlineDisabled(t *testing.T) {
	e := newEnv(t, nil)
	cfg := e.svc.Settings()
	if cfg.Backend != model.BackendPiper || cfg.OnlineEnabled {
		t.Fatalf("defaults not local: %+v", cfg)
	}
	// Online backends refused by default, no engine call.
	for _, b := range []string{model.BackendOpenAI, model.BackendAzure} {
		_, err := e.svc.Synthesize(context.Background(), model.SynthesizeRequest{Text: "hello", Backend: b})
		var od *model.OnlineDisabledError
		if !errors.As(err, &od) {
			t.Fatalf("backend %s: expected OnlineDisabledError, got %v", b, err)
		}
	}
	if e.engines[model.BackendOpenAI].callCount() != 0 || e.engines[model.BackendAzure].callCount() != 0 {
		t.Fatalf("online engine called while disabled")
	}
	// Enabling online but selecting an online backend in the same update is allowed.
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{OnlineEnabled: ptr(true), Backend: ptr(model.BackendAzure)}); err != nil {
		t.Fatalf("enable online: %v", err)
	}
	// Setting online backend while disabled is rejected.
	e2 := newEnv(t, nil)
	if _, _, err := e2.svc.UpdateSettings(model.SettingsPatch{Backend: ptr(model.BackendOpenAI)}); err == nil {
		t.Fatalf("online backend accepted while disabled")
	}
}

func TestSynthesizeCacheAndValidation(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	meta, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "  hello world  ", Voice: "v1", Speed: 1.0})
	if err != nil {
		t.Fatalf("synthesize: %v", err)
	}
	if meta.Cached || meta.Chars != 11 || meta.Format != "wav" || meta.Backend != model.BackendPiper || meta.Voice != "v1" {
		t.Fatalf("unexpected meta: %+v", meta)
	}
	if e.engines[model.BackendPiper].callCount() != 1 {
		t.Fatalf("engine calls = %d", e.engines[model.BackendPiper].callCount())
	}
	// Same text (trimmed) hits cache.
	meta2, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "hello world", Voice: "v1", Speed: 1.0})
	if err != nil || !meta2.Cached || meta2.AudioID != meta.AudioID {
		t.Fatalf("cache miss: %+v err=%v", meta2, err)
	}
	if e.engines[model.BackendPiper].callCount() != 1 {
		t.Fatalf("engine called again on cache hit")
	}
	// Different speed misses cache.
	meta3, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "hello world", Voice: "v1", Speed: 1.5})
	if err != nil || meta3.Cached || meta3.AudioID == meta.AudioID {
		t.Fatalf("speed not part of cache key: %+v err=%v", meta3, err)
	}
	// Inline base64 for plugin callers; cached hit still returns data.
	inline, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "hello world", Voice: "v1", IncludeData: true})
	if err != nil || inline.DataBase64 == "" || !inline.Cached {
		t.Fatalf("inline data missing: %+v err=%v", inline, err)
	}
	// Audio readable from cache.
	data, entry, err := e.svc.Audio(meta.AudioID)
	if err != nil || len(data) != len(wavBytes(1600)) || entry.Voice != "v1" {
		t.Fatalf("audio read failed: %v", err)
	}
	// Text validation.
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "   "}); err == nil {
		t.Fatalf("empty text accepted")
	}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "a\x00b"}); err == nil {
		t.Fatalf("control char accepted")
	}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: strings.Repeat("x", 1201)}); err == nil {
		t.Fatalf("over-limit text accepted")
	} else {
		var tl *model.TooLongError
		if !errors.As(err, &tl) {
			t.Fatalf("expected TooLongError, got %v", err)
		}
	}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "hi", Speed: 3.0}); err == nil {
		t.Fatalf("bad speed accepted")
	}
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "hi", Format: "mp3"}); err == nil {
		t.Fatalf("mp3 accepted")
	}
	// Invalid audio from the active backend is rejected and not cached (no fallback).
	e.engines[model.BackendPiper].audio = []byte("not wav")
	if _, err := e.svc.Synthesize(ctx, model.SynthesizeRequest{Text: "fresh text", NoFallback: true}); err == nil {
		t.Fatalf("invalid audio accepted")
	} else {
		var ia *model.InvalidAudioError
		if !errors.As(err, &ia) {
			t.Fatalf("expected InvalidAudioError, got %v", err)
		}
	}
}

func TestConcurrencyLimit(t *testing.T) {
	e := newEnv(t, nil)
	e.engines[model.BackendPiper].delay = 150 * time.Millisecond
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{MaxConcurrency: ptr(1)}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for i, text := range []string{"one", "two"} {
		wg.Add(1)
		go func(i int, text string) {
			defer wg.Done()
			_, err := e.svc.Synthesize(context.Background(), model.SynthesizeRequest{Text: text, Speed: 1.0 + float64(i)*0.1})
			errs <- err
		}(i, text)
	}
	time.Sleep(40 * time.Millisecond)
	wg.Wait()
	close(errs)
	busy := 0
	ok := 0
	for err := range errs {
		if err == nil {
			ok++
			continue
		}
		var b *model.BusyError
		if errors.As(err, &b) {
			busy++
			continue
		}
		t.Fatalf("unexpected error: %v", err)
	}
	if ok != 1 || busy != 1 {
		t.Fatalf("expected 1 ok + 1 busy, got ok=%d busy=%d", ok, busy)
	}
}

func TestTimeout(t *testing.T) {
	e := newEnv(t, nil)
	if _, _, err := e.svc.UpdateSettings(model.SettingsPatch{TimeoutSec: ptr(3)}); err != nil {
		t.Fatal(err)
	}
	block := make(chan struct{})
	e.engines[model.BackendPiper].block = block
	start := time.Now()
	_, err := e.svc.Synthesize(context.Background(), model.SynthesizeRequest{Text: "slow", NoFallback: true})
	close(block)
	if err == nil {
		t.Fatalf("expected timeout")
	}
	var te *model.TimeoutError
	if !errors.As(err, &te) {
		t.Fatalf("expected TimeoutError, got %v", err)
	}
	if time.Since(start) > 6*time.Second {
		t.Fatalf("timeout took too long: %v", time.Since(start))
	}
}

func TestSettingsAndCredentialIsolation(t *testing.T) {
	e := newEnv(t, nil)
	// Save credentials; file must be 0600 and masked views never reveal plaintext.
	key := "sk-proj-test-secret-key-1234567890"
	view, err := e.svc.SetCredential(model.ProviderOpenAI, key)
	if err != nil || !view.HasKey || view.MaskedTail != "7890" {
		t.Fatalf("set credential: %+v err=%v", view, err)
	}
	info, err := os.Stat(filepath.Join(e.dir, "secrets.json"))
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("secrets.json perm = %o, want 600", perm)
	}
	if st, _ := os.Stat(filepath.Join(e.dir, "config.json")); st != nil {
		if perm := st.Mode().Perm(); perm != 0o600 {
			t.Fatalf("config.json perm = %o, want 600", perm)
		}
	}
	// Settings API never contains the key.
	cfg := e.svc.Settings()
	if strings.Contains(cfg.OnlineOpenAI.BaseURL, key) {
		t.Fatalf("key in config")
	}
	status := e.svc.CredentialStatus()
	if status[model.ProviderOpenAI].HasKey != true || status[model.ProviderOpenAI].MaskedTail != "7890" {
		t.Fatalf("credential status: %+v", status[model.ProviderOpenAI])
	}
	// Changing online endpoint clears the credential.
	_, reset, err := e.svc.UpdateSettings(model.SettingsPatch{
		OnlineOpenAI: &model.OnlineOpenAIPatch{BaseURL: ptr("https://tts.example.com/v1")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(reset) != 1 || reset[0] != model.ProviderOpenAI {
		t.Fatalf("reset = %v", reset)
	}
	if e.svc.CredentialStatus()[model.ProviderOpenAI].HasKey {
		t.Fatalf("credential not cleared after endpoint change")
	}
	// Invalid settings rejected.
	bad := []model.SettingsPatch{
		{Backend: ptr("nope")},
		{MaxChars: ptr(0)},
		{TimeoutSec: ptr(1)},
		{MaxConcurrency: ptr(9)},
		{CacheMaxMB: ptr(0)},
		{MaxDurationSec: ptr(1)},
		{DefaultSpeed: ptr(5.0)},
		{LocalOpenAI: &model.LocalOpenAIPatch{BaseURL: ptr("http://192.0.2.5:8880/v1")}},
		{OnlineOpenAI: &model.OnlineOpenAIPatch{BaseURL: ptr("http://api.example.com/v1")}},
		{OnlineOpenAI: &model.OnlineOpenAIPatch{BaseURL: ptr("https://127.0.0.1/v1")}},
		{Azure: &model.AzurePatch{Region: ptr("bad region!")}},
		{Piper: &model.PiperPatch{ModelDir: ptr("relative/path")}},
	}
	for i, p := range bad {
		if _, _, err := e.svc.UpdateSettings(p); err == nil {
			t.Fatalf("bad patch %d accepted", i)
		}
	}
	// Restart persistence: new service reads config/secrets.
	st, err := store.New(e.dir)
	if err != nil {
		t.Fatal(err)
	}
	svc2, err := New(st)
	if err != nil {
		t.Fatal(err)
	}
	if got := svc2.Settings().OnlineOpenAI.BaseURL; got != "https://tts.example.com/v1" {
		t.Fatalf("settings not persisted: %q", got)
	}
}

func TestClearCacheAndPreview(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	if _, err := e.svc.Preview(ctx, model.SynthesizeRequest{Voice: "v1"}); err != nil {
		t.Fatalf("preview: %v", err)
	}
	st := e.svc.Status(ctx)
	if st.Cache.Entries != 1 || st.Cache.Bytes == 0 {
		t.Fatalf("cache stats: %+v", st.Cache)
	}
	if !st.Backends[model.BackendPiper].Available || !st.Backends[model.BackendPiper].Configured {
		t.Fatalf("backend status: %+v", st.Backends[model.BackendPiper])
	}
	if st.OnlineEnabled {
		t.Fatalf("online enabled by default")
	}
	removed, freed, err := e.svc.ClearCache()
	if err != nil || removed != 1 || freed == 0 {
		t.Fatalf("clear: %d %d %v", removed, freed, err)
	}
	if e.svc.Status(ctx).Cache.Entries != 0 {
		t.Fatalf("cache not empty")
	}
	// Preview text defaults to Chinese for zh voices and respects maxChars.
	meta, err := e.svc.Preview(ctx, model.SynthesizeRequest{Voice: "zh-CN-XiaoxiaoNeural"})
	if err != nil || meta.Chars == 0 {
		t.Fatalf("zh preview: %+v err=%v", meta, err)
	}
	if _, err := e.svc.Preview(ctx, model.SynthesizeRequest{Text: strings.Repeat("字", 2000)}); err == nil {
		t.Fatalf("overlong preview accepted")
	}
}
