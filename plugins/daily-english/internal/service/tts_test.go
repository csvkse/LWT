package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/daily-english/internal/llm"
	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/store"
)

// fakeTTS simulates local-tts behind the host broker: small clips are returned
// inline (base64), large clips only via chunked reads (empty dataBase64), and
// every call is recorded.
type fakeTTS struct {
	mu          sync.Mutex
	available   bool
	failSynthes bool
	failFetch   bool
	large       bool
	chunkSize   int
	synthCalls  []string
	fetchCalls  []string
	audioByID   map[string][]byte
	seq         int
}

func newFakeTTS() *fakeTTS {
	return &fakeTTS{available: true, chunkSize: 96 * 1024, audioByID: map[string][]byte{}}
}

func (f *fakeTTS) Available() bool { return f.available }

func (f *fakeTTS) makeAudio(text string) []byte {
	// Deterministic PCM WAV with one sample per rune so concatenated audio
	// length reflects the full (untruncated) text.
	const sampleRate = 16000
	frames := len([]rune(text)) * 10
	if f.large {
		frames += 200000 // ~400 KiB raw PCM -> exceeds 180 KiB inline limit
	}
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
		_ = binary.Write(&buf, binary.LittleEndian, int16((i%200)+1))
	}
	return buf.Bytes()
}

func (f *fakeTTS) Synthesize(ctx context.Context, text, voice string, speed float64) (model.SynthesisMeta, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.synthCalls = append(f.synthCalls, text)
	if f.failSynthes {
		return model.SynthesisMeta{}, &TTSError{Code: "not_configured", Message: "piper missing"}
	}
	audio := f.makeAudio(text)
	sum := sha256.Sum256(audio)
	sha := hex.EncodeToString(sum[:])
	id := fmt.Sprintf("%064x", sha256.Sum256([]byte(fmt.Sprintf("%d|%s", f.seq, text))))
	f.seq++
	f.audioByID[id] = audio
	meta := model.SynthesisMeta{
		AudioID: id, URL: "/plugins/local-tts/api/audio/" + id, Backend: "piper",
		Voice: voice, Speed: speed, Format: "wav", Bytes: int64(len(audio)),
		SHA256: sha, Chars: len([]rune(text)),
	}
	if len(audio) <= 180*1024 {
		meta.DataBase64 = base64.StdEncoding.EncodeToString(audio)
	} else {
		meta.InlineNote = "音频超过内联上限"
	}
	return meta, nil
}

func (f *fakeTTS) FetchAudio(ctx context.Context, audioID string, totalBytes int64, sha string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fetchCalls = append(f.fetchCalls, audioID)
	if f.failFetch {
		return nil, &TTSError{Code: "timeout", Message: "fetch failed"}
	}
	data, ok := f.audioByID[audioID]
	if !ok {
		return nil, &TTSError{Code: "not_found", Message: "missing"}
	}
	if totalBytes > 0 && int64(len(data)) != totalBytes {
		return nil, &TTSError{Code: "truncated", Message: "bad length"}
	}
	return data, nil
}

func (f *fakeTTS) synthCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.synthCalls)
}

func (f *fakeTTS) fetchCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.fetchCalls)
}

func newTTSService(t *testing.T, tts TTSClient) (*Service, *store.Store, *fakeModel, string) {
	t.Helper()
	fake := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
	}}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	opts := []Option{fixedClock(now), WithLLMFactory(factoryFor(fake))}
	if tts != nil {
		opts = append(opts, WithTTSClient(tts))
	}
	svc, st, dir := newTestService(t, opts...)
	configureModel(t, svc, fake)
	// configureModel forces browser-speech; restore auto so local-tts is used.
	auto := model.TTSModeAuto
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{TTSMode: &auto}}); err != nil {
		t.Fatal(err)
	}
	return svc, st, fake, dir
}

func TestSplitTextForTTSPreservesFullContent(t *testing.T) {
	long := strings.Repeat("The family went home and ate a warm dinner together. ", 30)
	chunks := SplitTextForTTS(long, 120)
	if len(chunks) < 5 {
		t.Fatalf("expected multiple chunks, got %d", len(chunks))
	}
	for i, c := range chunks {
		if n := len([]rune(c)); n > 120 {
			t.Fatalf("chunk %d too long: %d", i, n)
		}
	}
	joined := strings.Join(chunks, " ")
	// No content loss: every word appears in order.
	if strings.Join(strings.Fields(joined), " ") != strings.Join(strings.Fields(long), " ") {
		t.Fatalf("chunking dropped content")
	}
	short := "Hello world."
	if got := SplitTextForTTS(short, 120); len(got) != 1 || got[0] != short {
		t.Fatalf("short text changed: %v", got)
	}
}

func TestConcatWAVMergesSegments(t *testing.T) {
	f := newFakeTTS()
	a := f.makeAudio("first sentence")
	b := f.makeAudio("second sentence")
	merged, err := concatWAV([][]byte{a, b})
	if err != nil {
		t.Fatal(err)
	}
	info, err := parseWAV(merged)
	if err != nil {
		t.Fatal(err)
	}
	ia, _ := parseWAV(a)
	ib, _ := parseWAV(b)
	if len(info.data) != len(ia.data)+len(ib.data) {
		t.Fatalf("merged data = %d, want %d", len(info.data), len(ia.data)+len(ib.data))
	}
	if info.sampleRate != 16000 || info.channels != 1 || info.bitsPerSample != 16 {
		t.Fatalf("format changed: %+v", info)
	}
	if _, err := concatWAV(nil); err == nil {
		t.Fatalf("empty concat accepted")
	}
}

func TestAudioSynthesizeChunkedLargeAndCache(t *testing.T) {
	tts := newFakeTTS()
	tts.large = true // forces chunked fetch (no inline data)
	svc, _, _, dir := newTTSService(t, tts)
	day, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"})
	if err != nil || day.Status != model.StatusReady {
		t.Fatalf("generate: %v %+v", err, day)
	}
	svc.WaitPrefetch()
	// Prefetch kicked off by persistReady generated all keys asynchronously.
	item, ok := svc.AudioItemFor("2026-12-24", model.AudioKeyPassage)
	if !ok || item.Status != model.AudioItemReady {
		t.Fatalf("passage audio not ready: %+v ok=%v", item, ok)
	}
	if item.Segments < 1 || item.Bytes <= 180*1024 {
		t.Fatalf("large audio metadata wrong: %+v", item)
	}
	if tts.fetchCount() == 0 {
		t.Fatalf("expected chunked fetch for large audio")
	}
	// No truncation: the concatenated audio data must be longer than one chunk's
	// worth of samples and the stored file must match its SHA256.
	data, err := svc.OpenAudio("2026-12-24", model.AudioKeyPassage)
	if err != nil {
		t.Fatal(err)
	}
	if sha256Hex(data) != item.SHA256 || int64(len(data)) != item.Bytes {
		t.Fatalf("stored audio mismatch")
	}
	if len(data) <= 180*1024 {
		t.Fatalf("stored audio too small: %d", len(data))
	}
	// Listening questions also got audio.
	for _, qid := range []string{"q1", "q2"} {
		it, ok := svc.AudioItemFor("2026-12-24", qid)
		if !ok || it.Status != model.AudioItemReady {
			t.Fatalf("listening %s audio not ready: %+v", qid, it)
		}
	}
	// Re-prefetch without force is a no-op (cached, no new synthesis).
	before := tts.synthCount()
	res, err := svc.TriggerPrefetch("2026-12-24", false)
	if err != nil || len(res.Keys) != 0 {
		t.Fatalf("cached prefetch: %v %+v", err, res)
	}
	svc.WaitPrefetch()
	if tts.synthCount() != before {
		t.Fatalf("cached audio re-synthesized: %d -> %d", before, tts.synthCount())
	}
	// Media files are 0600 under state dir media/.
	info, err := os.Stat(filepath.Join(dir, "media", "2026-12-24-passage.wav"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("media file: %v %v", err, info)
	}
}

func TestLongArticleSplitIntoOrderedChunksWithoutShortening(t *testing.T) {
	tts := newFakeTTS()
	svc, st, _, _ := newTTSService(t, tts)
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	longPara := strings.Repeat("Every morning the children walk to school and talk about the weather. ", 60)
	day := &model.DayArtifact{
		ArtifactV: 1, ID: "d_20261224", Date: "2026-12-24", Level: "A2", Title: "Long",
		Passage: []model.Paragraph{{ID: "p1", Text: longPara}},
		Status:  model.StatusReady, CreatedAt: now, UpdatedAt: now,
		Media: model.Media{Audio: model.AudioInfo{Status: model.AudioStatusNone, Mode: model.TTSModeBrowser}},
	}
	if err := st.SaveDay(day); err != nil {
		t.Fatal(err)
	}
	item, err := svc.synthesizeAudioItem(context.Background(), "2026-12-24", model.AudioKeyPassage, false)
	if err != nil || item.Status != model.AudioItemReady {
		t.Fatalf("synthesize: %v %+v", err, item)
	}
	if item.Segments < 4 {
		t.Fatalf("expected many segments, got %d", item.Segments)
	}
	// All text was sent to local-tts across chunks (no shortening).
	joined := strings.Join(tts.synthCalls, " ")
	if strings.Join(strings.Fields(joined), " ") != strings.Join(strings.Fields(longPara), " ") {
		t.Fatalf("synthesis chunks dropped article content")
	}
	// Output duration (samples) equals sum of all chunks.
	wantSamples := 0
	for _, c := range tts.synthCalls {
		wantSamples += len([]rune(c)) * 10
	}
	data, _ := svc.OpenAudio("2026-12-24", model.AudioKeyPassage)
	info, err := parseWAV(data)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(info.data) / 2; got != wantSamples {
		t.Fatalf("merged samples = %d, want %d", got, wantSamples)
	}
}

func TestAudioFailureMarksItemAndFallsBack(t *testing.T) {
	tts := newFakeTTS()
	tts.failSynthes = true
	svc, _, _, _ := newTTSService(t, tts)
	if _, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	svc.WaitPrefetch()
	item, ok := svc.AudioItemFor("2026-12-24", model.AudioKeyPassage)
	if !ok || item.Status != model.AudioItemFailed || item.Reason != "not_configured" {
		t.Fatalf("failed item = %+v ok=%v", item, ok)
	}
	if _, err := svc.OpenAudio("2026-12-24", model.AudioKeyPassage); err == nil {
		t.Fatalf("failed audio should not exist on disk")
	}
	// Fetch failure after successful synthesis also fails cleanly.
	tts2 := newFakeTTS()
	tts2.large = true
	tts2.failFetch = true
	svc2, _, _, _ := newTTSService(t, tts2)
	if _, err := svc2.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	svc2.WaitPrefetch()
	item2, _ := svc2.AudioItemFor("2026-12-24", model.AudioKeyPassage)
	if item2.Status != model.AudioItemFailed || item2.Reason != "timeout" {
		t.Fatalf("fetch failure item = %+v", item2)
	}
}

func TestBrowserModeNeverCallsTTS(t *testing.T) {
	tts := newFakeTTS()
	svc, _, _, _ := newTTSService(t, tts)
	mode := model.TTSModeBrowser
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{TTSMode: &mode}}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	svc.WaitPrefetch()
	if tts.synthCount() != 0 {
		t.Fatalf("browser mode called local-tts: %d", tts.synthCount())
	}
	res, err := svc.TriggerPrefetch("2026-12-24", false)
	if err != nil || res.Mode != model.TTSModeBrowser {
		t.Fatalf("prefetch in browser mode: %v %+v", err, res)
	}
	if tts.synthCount() != 0 {
		t.Fatalf("prefetch in browser mode called local-tts")
	}
}

func TestHistoricalBackfillAndStatus(t *testing.T) {
	tts := newFakeTTS()
	svc, st, _, _ := newTTSService(t, tts)
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	day, _ := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"})
	svc.WaitPrefetch()
	// Simulate a historical day created before local-tts was enabled: no items.
	day.Media = model.Media{Audio: model.AudioInfo{Status: model.AudioStatusNone, Mode: model.TTSModeBrowser}}
	day.UpdatedAt = now
	if err := st.SaveDay(day); err != nil {
		t.Fatal(err)
	}
	before := tts.synthCount()
	res, err := svc.TriggerPrefetch("2026-12-24", false)
	if err != nil || !res.Started {
		t.Fatalf("backfill not started: %v %+v", err, res)
	}
	svc.WaitPrefetch()
	if tts.synthCount() <= before {
		t.Fatalf("backfill did not synthesize")
	}
	sum, err := svc.AudioSummary("2026-12-24")
	if err != nil {
		t.Fatal(err)
	}
	if sum.Items[model.AudioKeyPassage].Status != model.AudioItemReady {
		t.Fatalf("backfill item = %+v", sum.Items[model.AudioKeyPassage])
	}
	st2 := svc.TTSStatus()
	if st2.Mode != model.TTSModeLocal || !st2.Available {
		t.Fatalf("tts status = %+v", st2)
	}
}

// --- playback-aware scoring ------------------------------------------------

func TestUnplayedListeningExcludedSixOfSixCompletion75(t *testing.T) {
	tts := newFakeTTS()
	svc, _, _, dir := newTTSService(t, tts)
	if _, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	svc.WaitPrefetch()
	att, err := svc.CreateAttempt("2026-12-24", false, false, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	// Neither listening question played successfully (q1 never reported,
	// q2 failed): filled answers for both must NOT count.
	if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: "q2", Status: model.PlaybackFailed, Method: model.TTSModeLocal, Reason: "audio-error"}); err != nil {
		t.Fatal(err)
	}
	answers := map[string]any{
		"q1": "B", "q2": "B",
		"q3": map[string]any{"b1": "home"}, "q4": map[string]any{"b1": "branch"},
		"q5": "B", "q6": "A", "q7": "their mother", "q8": "a bird",
	}
	res, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: answers})
	if err != nil {
		t.Fatal(err)
	}
	r := res.Result
	if r.Earned != 6 || r.MaxScore != 6 || r.Percent != 100 {
		t.Fatalf("score = %v/%v (%v), want 6/6 (100) with both listening items excluded", r.Earned, r.MaxScore, r.Percent)
	}
	if r.TotalQuestions != 8 || r.CountedQuestions != 6 || r.CompletionPercent != 75 {
		t.Fatalf("completion = %d/%d (%v), want 6/8 (75)", r.CountedQuestions, r.TotalQuestions, r.CompletionPercent)
	}
	if r.ExcludedListening != 2 || !r.PlaybackKnown {
		t.Fatalf("excluded=%d known=%v", r.ExcludedListening, r.PlaybackKnown)
	}
	byID := map[string]model.ItemResult{}
	for _, it := range r.Items {
		byID[it.QID] = it
	}
	if byID["q1"].Counted != false || byID["q1"].Played == nil || *byID["q1"].Played || byID["q1"].ExcludedReason != "not_played" {
		t.Fatalf("q1 should be excluded as not played: %+v", byID["q1"])
	}
	if byID["q2"].Counted != false || byID["q2"].Earned != 0 || byID["q2"].ExcludedReason != "playback_failed" {
		t.Fatalf("q2 should be excluded: %+v", byID["q2"])
	}
	// Submitted attempts are immutable for playback changes.
	_, err = svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: "q2", Status: model.PlaybackPlayed, Method: model.TTSModeLocal})
	if !IsConflict(err) {
		t.Fatalf("playback after submit: %v", err)
	}
	// History, reload and a fresh Service over the same dir agree.
	hist, _ := svc.AttemptHistory("2026-12-24")
	if len(hist) != 1 || hist[0].Result.CompletionPercent != 75 || hist[0].Result.Earned != 6 || !hist[0].PlaybackKnown {
		t.Fatalf("history mismatch: %+v", hist)
	}
	st2, _ := store.New(dir)
	svc2, err := New(st2, fixedClock(time.Date(2026, 12, 25, 9, 0, 0, 0, time.UTC)), WithTTSClient(tts))
	if err != nil {
		t.Fatal(err)
	}
	view, err := svc2.GetDay("2026-12-24", att.AttemptID)
	if err != nil || view.ActiveAttempt == nil || view.ActiveAttempt.Result.CompletionPercent != 75 || view.ActiveAttempt.Result.Earned != 6 {
		t.Fatalf("reload view = %+v err=%v", view, err)
	}
	sum := svc2.AttemptSummaryPublic("2026-12-24")
	if sum == nil || sum.LastCompletion != 75 || !sum.PlaybackKnown || sum.ExcludedListening != 2 {
		t.Fatalf("summary = %+v", sum)
	}
	// Retest is stored separately and starts fresh (no inherited playback).
	rt, err := svc2.CreateAttempt("2026-12-24", true, true, true, 42)
	if err != nil {
		t.Fatal(err)
	}
	if rt.PlaybackKnown != true || len(rt.Playback) != 0 {
		t.Fatalf("retest should start without playback: %+v", rt)
	}
	hist2, _ := svc2.AttemptHistory("2026-12-24")
	if len(hist2) != 2 {
		t.Fatalf("history should keep both attempts, got %d", len(hist2))
	}
	// Re-submitting the first attempt idempotently keeps its result unchanged.
	res2, err := svc2.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: answers})
	if err != nil || res2.Result.CompletionPercent != 75 || res2.Result.Earned != 6 {
		t.Fatalf("idempotent submit changed result: %v %+v", err, res2.Result)
	}
}

func TestPlaybackSuccessNotErasedByLaterFailure(t *testing.T) {
	tts := newFakeTTS()
	svc, _, _, _ := newTTSService(t, tts)
	if _, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	svc.WaitPrefetch()
	att, err := svc.CreateAttempt("2026-12-24", false, false, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: "q1", Status: model.PlaybackPlayed, Method: model.TTSModeLocal}); err != nil {
		t.Fatal(err)
	}
	pa, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: "q1", Status: model.PlaybackFailed, Method: model.TTSModeLocal, Reason: "later"})
	if err != nil {
		t.Fatal(err)
	}
	ps := pa.Playback["q1"]
	if !ps.Played || ps.Status != model.PlaybackPlayed {
		t.Fatalf("later failure erased success: %+v", ps)
	}
	// q1 counts, q2 (unplayed) is excluded -> 7/7, completion 7/8.
	answers := map[string]any{"q1": "B", "q2": "B", "q3": map[string]any{"b1": "home"}, "q4": map[string]any{"b1": "branch"}, "q5": "B", "q6": "A", "q7": "their mother", "q8": "a bird"}
	res, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: answers})
	if err != nil {
		t.Fatal(err)
	}
	if res.Result.Earned != 7 || res.Result.MaxScore != 7 || res.Result.CompletionPercent != 87.5 {
		t.Fatalf("result = %+v", res.Result)
	}
}

func TestLegacyAttemptWithoutPlaybackMarkedUnknown(t *testing.T) {
	tts := newFakeTTS()
	svc, st, _, _ := newTTSService(t, tts)
	if _, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	svc.WaitPrefetch()
	att, err := svc.CreateAttempt("2026-12-24", false, false, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a legacy attempt file (no playbackKnown / playback fields).
	af, _ := st.LoadAttempts("2026-12-24")
	for i := range af.Attempts {
		af.Attempts[i].PlaybackKnown = false
		af.Attempts[i].Playback = nil
	}
	if err := st.SaveAttempts("2026-12-24", af); err != nil {
		t.Fatal(err)
	}
	answers := map[string]any{"q1": "B", "q2": "B", "q3": map[string]any{"b1": "home"}, "q4": map[string]any{"b1": "branch"}, "q5": "B", "q6": "A", "q7": "their mother", "q8": "a bird"}
	res, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: answers})
	if err != nil {
		t.Fatal(err)
	}
	r := res.Result
	if r.PlaybackKnown || r.Earned != 8 || r.CountedQuestions != 8 || r.CompletionPercent != 100 {
		t.Fatalf("legacy attempt should keep original 8/8 and be marked unknown: %+v", r)
	}
	if res.PlaybackKnown {
		t.Fatalf("public attempt should mark playbackKnown=false for legacy")
	}
	// Response JSON explicitly carries playbackKnown=false so the UI can label 未知.
	raw, _ := json.Marshal(r)
	if !strings.Contains(string(raw), `"playbackKnown":false`) {
		t.Fatalf("legacy result JSON lacks playbackKnown=false: %s", raw)
	}
	// An invalid qid / non-listening qid is rejected.
	if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: "q3", Status: model.PlaybackPlayed}); err == nil {
		t.Fatalf("non-listening qid accepted")
	}
	var ve *ValidationError
	if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: "q1", Status: "bogus"}); !errors.As(err, &ve) {
		t.Fatalf("bogus status: %v", err)
	}
}

// Ensure model settings accept the new TTS fields and persist them.
func TestTTSSettingsValidationAndPersistence(t *testing.T) {
	svc, _, _ := newTestService(t, WithLLMFactory(func(cfg llm.Config, key string) (ChatCaller, error) {
		return &fakeModel{}, nil
	}))
	bad := "ftp"
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{TTSMode: &bad}}); err == nil {
		t.Fatalf("invalid tts_mode accepted")
	}
	mode := model.TTSModeLocal
	voice := "en_US-lessac-medium"
	speed := 1.25
	view, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{TTSMode: &mode, TTSVoice: &voice, TTSSpeed: &speed}})
	if err != nil {
		t.Fatal(err)
	}
	if view.Endpoint.TTSMode != model.TTSModeLocal || view.Endpoint.TTSVoice != voice || view.Endpoint.TTSSpeed != 1.25 {
		t.Fatalf("tts settings not saved: %+v", view.Endpoint)
	}
	badSpeed := 3.0
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{TTSSpeed: &badSpeed}}); err == nil {
		t.Fatalf("out-of-range speed accepted")
	}
}

// --- host interop gateway client -------------------------------------------

func TestHostTTSClientGatewayContractAndChunkedLargeAudio(t *testing.T) {
	large := newFakeTTS()
	large.large = true
	audio := large.makeAudio("full passage text that is long enough")
	sum := sha256.Sum256(audio)
	sha := hex.EncodeToString(sum[:])
	id := strings.Repeat("ab", 32)
	var seen []map[string]any
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/Plugins/Invoke" {
			t.Errorf("unexpected path %s", r.URL.Path)
			http.Error(w, "no", 404)
			return
		}
		if r.Header.Get("X-LWT-Internal-Secret") != "caller-secret" {
			t.Errorf("caller secret missing")
			http.Error(w, "unauth", 401)
			return
		}
		var req hostInvokeRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.PluginID != "local-tts" {
			t.Errorf("pluginId = %q", req.PluginID)
		}
		seen = append(seen, map[string]any{"action": req.ActionOrPath, "method": req.Method, "payload": req.Payload})
		var out any
		status := 200
		ok := true
		switch {
		case strings.HasPrefix(req.ActionOrPath, "api/synthesize"):
			// Inline omitted because audio > 180 KiB; mirror local-tts meta.
			out = map[string]any{"audioId": id, "bytes": len(audio), "sha256": sha, "backend": "piper", "voice": "en_US-lessac-medium", "format": "wav", "chars": 40, "inlineNote": "音频超过内联上限"}
		case strings.HasPrefix(req.ActionOrPath, "api/audio/"):
			u, _ := url.Parse(req.ActionOrPath)
			off, _ := strconv.Atoi(u.Query().Get("offset"))
			ln, _ := strconv.Atoi(u.Query().Get("length"))
			if ln > 96*1024 {
				t.Errorf("chunk length %d exceeds bound", ln)
			}
			end := off + ln
			if end > len(audio) {
				end = len(audio)
			}
			out = map[string]any{"audioId": id, "offset": off, "length": end - off, "totalBytes": len(audio), "sha256": sha, "eof": end >= len(audio), "dataBase64": base64.StdEncoding.EncodeToString(audio[off:end])}
		default:
			status, ok = 404, false
			out = map[string]any{"error": "not found", "code": "not_found"}
		}
		raw, _ := json.Marshal(out)
		if len(raw) > MaxHostResponseBytes {
			t.Errorf("mock response exceeds host broker limit: %d", len(raw))
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": ok, "statusCode": status, "output": string(raw)})
	}))
	defer gw.Close()
	client := &hostTTSClient{baseURL: gw.URL, secret: "caller-secret", http: gw.Client()}
	if !client.Available() {
		t.Fatalf("client should be available")
	}
	meta, err := client.Synthesize(context.Background(), "full passage text that is long enough", "en_US-lessac-medium", 1.0)
	if err != nil {
		t.Fatal(err)
	}
	if meta.DataBase64 != "" || meta.Bytes != int64(len(audio)) {
		t.Fatalf("meta = %+v", meta)
	}
	got, err := client.FetchAudio(context.Background(), meta.AudioID, meta.Bytes, meta.SHA256)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, audio) {
		t.Fatalf("chunked audio mismatch: got %d want %d", len(got), len(audio))
	}
	if len(seen) < 3 {
		t.Fatalf("expected synth + multiple chunk calls, got %d", len(seen))
	}
	// Host denial surfaces a sanitised code.
	denied := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unauth", 401)
	}))
	defer denied.Close()
	c2 := &hostTTSClient{baseURL: denied.URL, secret: "caller-secret", http: denied.Client()}
	if _, err := c2.Synthesize(context.Background(), "hi", "", 1); err == nil {
		t.Fatalf("denied gateway accepted")
	} else {
		var te *TTSError
		if !errors.As(err, &te) || te.Code != "gateway_denied" {
			t.Fatalf("denied err = %v", err)
		}
	}
	// local-tts error codes are mapped.
	refused := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		out, _ := json.Marshal(map[string]any{"error": "piper missing", "code": "not_configured"})
		_ = json.NewEncoder(w).Encode(map[string]any{"success": false, "statusCode": 422, "output": string(out)})
	}))
	defer refused.Close()
	c3 := &hostTTSClient{baseURL: refused.URL, secret: "caller-secret", http: refused.Client()}
	if _, err := c3.Synthesize(context.Background(), "hi", "", 1); err == nil {
		t.Fatalf("not_configured accepted")
	} else {
		var te *TTSError
		if !errors.As(err, &te) || te.Code != "not_configured" || te.Status != 422 {
			t.Fatalf("mapped err = %v", err)
		}
	}
}
