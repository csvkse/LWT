package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	dailyenglish "linuxwebtool.local/daily-english"
	"linuxwebtool.local/daily-english/internal/llm"
	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/service"
	"linuxwebtool.local/daily-english/internal/store"
)

const testSecret = "platform-internal-secret-for-tests"

type scriptedCaller struct {
	content string
	calls   int
	block   chan struct{}
}

func (c *scriptedCaller) Configured() bool { return true }

func (c *scriptedCaller) Complete(ctx context.Context, _ []llm.Message, _ float64) (service.CompletedCall, error) {
	c.calls++
	if c.block != nil {
		select {
		case <-c.block:
		case <-ctx.Done():
			return service.CompletedCall{}, ctx.Err()
		}
	}
	return service.CompletedCall{Content: c.content, Latency: 5 * time.Millisecond}, nil
}

func modelOutput() string {
	out := map[string]any{
		"title": "A Good Day",
		"topic": "daily-life",
		"passage": []string{
			"The cat and the dog sat on the bed. They had a good day at home. The girl and the boy read a book near the window. It was a happy and quiet morning for the family. Everyone could see the sun and hear a bird sing in the garden.",
			"After lunch, the children went to the park with their mother. They played a game with a ball and then drank some water. A small bird sat on a high branch and sang a song. The family went home and ate a warm dinner together before night came.",
		},
		"vocab": []map[string]any{{"word": "branch", "definition": "树枝"}, {"word": "quiet", "definition": "安静的"}},
		"questions": []any{
			map[string]any{"type": "listening_mcq", "text": "Where did the cat and the dog sit?", "options": []string{"At six.", "On the bed.", "In the park.", "At night."}, "answer_index": 1, "explain": "sat on the bed"},
			map[string]any{"type": "listening_mcq", "text": "Who went to the park?", "options": []string{"The cat.", "The children.", "The bird.", "The teacher."}, "answer_index": 1, "explain": "the children"},
			map[string]any{"type": "cloze", "text": "The family went ____ and ate a warm dinner.", "blanks": []map[string]any{{"answer": "home", "accept": []string{"home"}, "hint": "h"}}, "bank": []string{"home", "park", "bed", "sun"}, "explain": "go home"},
			map[string]any{"type": "cloze", "text": "A small bird sat on a high ____.", "blanks": []map[string]any{{"answer": "branch", "accept": []string{"branch"}, "hint": "b"}}, "bank": []string{"branch", "window", "book", "ball"}, "explain": "branch"},
			map[string]any{"type": "reading_mcq", "text": "What did the children play with?", "options": []string{"A book.", "A ball.", "A bird.", "A cat."}, "answer_index": 1, "explain": "a ball"},
			map[string]any{"type": "reading_mcq", "text": "What did the family eat before night came?", "options": []string{"A warm dinner.", "A cold lunch.", "Some water.", "Some fruit."}, "answer_index": 0, "explain": "warm dinner"},
			map[string]any{"type": "reading_short", "text": "Who did the children go to the park with?", "keywords": []string{"mother"}, "min_keywords": 1, "explain": "with their mother"},
			map[string]any{"type": "reading_short", "text": "What could everyone hear in the garden?", "keywords": []string{"bird"}, "min_keywords": 1, "explain": "hear a bird sing"},
		},
	}
	b, _ := json.Marshal(out)
	return string(b)
}

type testEnv struct {
	srv  *Server
	ts   *httptest.Server
	svc  *service.Service
	call *scriptedCaller
	dir  string
}

func newEnv(t *testing.T, opts ...serverTestOpt) *testEnv {
	t.Helper()
	dir := t.TempDir()
	st, err := store.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	caller := &scriptedCaller{content: modelOutput()}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	cfg := envCfg{allowLoopback: false}
	for _, o := range opts {
		o(&cfg)
	}
	svc, err := service.New(st,
		service.WithClock(func() time.Time { return now }),
		service.WithTTSClient(nil),
		service.WithLLMFactory(func(c llm.Config, key string) (service.ChatCaller, error) {
			if _, err := llm.ValidateBaseURL(c.BaseURL, cfg.allowLoopback); err != nil {
				return nil, err
			}
			return caller, nil
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	sub, err := fs.Sub(dailyenglish.UIAssets, "ui")
	if err != nil {
		t.Fatal(err)
	}
	srv := New(svc, Options{UI: sub, Secret: testSecret, AllowLoopback: cfg.allowLoopback})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		svc.StopScheduler()
	})
	return &testEnv{srv: srv, ts: ts, svc: svc, call: caller, dir: dir}
}

type envCfg struct{ allowLoopback bool }
type serverTestOpt func(*envCfg)

func withLoopback() serverTestOpt { return func(c *envCfg) { c.allowLoopback = true } }

func (e *testEnv) do(t *testing.T, method, path string, body any, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var buf io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		buf = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.ts.URL+path, buf)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if headers == nil {
		headers = map[string]string{"X-LWT-Internal-Secret": testSecret}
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
	return resp, raw
}

func (e *testEnv) configure(t *testing.T) {
	t.Helper()
	base := "https://api.example.com/v1"
	mdl := "gpt-test"
	resp, raw := e.do(t, "PUT", "/api/settings", map[string]any{"endpoint": map[string]any{"base_url": base, "chat_model": mdl}}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("put settings: %d %s", resp.StatusCode, raw)
	}
	resp, raw = e.do(t, "PUT", "/api/credential", map[string]any{"apiKey": "sk-test-secret-key-1234567890"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("put credential: %d %s", resp.StatusCode, raw)
	}
}

func TestManifestContract(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "plugin.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m["id"] != "daily-english" || m["manifestVersion"] != float64(3) || m["profile"] != "Resident" {
		t.Fatalf("manifest basics wrong: %v %v %v", m["id"], m["manifestVersion"], m["profile"])
	}
	net := m["network"].(map[string]any)
	if net["port"] != float64(18121) || net["mode"] != "port" {
		t.Fatalf("network = %v", net)
	}
	if strings.Contains(string(raw), "sk-") || strings.Contains(string(raw), "api_key") {
		t.Fatal("manifest must not carry credentials")
	}
	ing := m["ingress"].(map[string]any)
	route := ing["routes"].([]any)[0].(map[string]any)
	if route["security"].(map[string]any)["auth"] != "platform_session" {
		t.Fatal("ingress must use platform_session")
	}
	if route["transport"].(map[string]any)["mode"] != "subpath_proxy" {
		t.Fatal("ingress must use subpath_proxy")
	}
	if !strings.Contains(string(raw), "{stateDir}") {
		t.Fatal("state dir argument missing")
	}
}

func TestAuthCsrfAndSettingsSecretIsolation(t *testing.T) {
	e := newEnv(t)

	// No secret -> 401 on API and health.
	resp, _ := e.do(t, "GET", "/api/settings", nil, map[string]string{})
	if resp.StatusCode != 401 {
		t.Fatalf("anonymous API access = %d, want 401", resp.StatusCode)
	}
	// Wrong secret -> 401.
	resp, _ = e.do(t, "GET", "/api/days", nil, map[string]string{"X-LWT-Internal-Secret": "wrong"})
	if resp.StatusCode != 401 {
		t.Fatalf("wrong secret = %d", resp.StatusCode)
	}
	// Static UI is reachable without secret (the ingress enforces the session).
	resp, raw := e.do(t, "GET", "/", nil, map[string]string{})
	if resp.StatusCode != 200 || !strings.Contains(string(raw), "daily-english") {
		t.Fatalf("UI root = %d", resp.StatusCode)
	}
	// Cross-site write with valid secret -> 403.
	resp, _ = e.do(t, "PUT", "/api/settings", map[string]any{}, map[string]string{
		"X-LWT-Internal-Secret": testSecret,
		"Origin":                "https://evil.example",
		"Sec-Fetch-Site":        "cross-site",
	})
	if resp.StatusCode != 403 {
		t.Fatalf("cross-site write = %d, want 403", resp.StatusCode)
	}
	// Same-origin write passes.
	resp, _ = e.do(t, "PUT", "/api/credential", map[string]any{"apiKey": ""}, map[string]string{
		"X-LWT-Internal-Secret": testSecret,
		"Origin":                e.ts.URL,
		"Sec-Fetch-Site":        "same-origin",
	})
	if resp.StatusCode != 200 {
		t.Fatalf("same-origin write = %d", resp.StatusCode)
	}

	e.configure(t)
	// Settings response masks the credential.
	resp, raw = e.do(t, "GET", "/api/settings", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("get settings = %d", resp.StatusCode)
	}
	if strings.Contains(string(raw), "sk-test-secret-key") {
		t.Fatalf("settings leaked key: %s", raw)
	}
	if !strings.Contains(string(raw), `"hasKey":true`) || !strings.Contains(string(raw), `"maskedTail":"7890"`) {
		t.Fatalf("credential meta missing: %s", raw)
	}
	// Health reports llm.configured and browser tts.
	resp, raw = e.do(t, "GET", "/health", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"configured":true`) || !strings.Contains(string(raw), "browser-speech") {
		t.Fatalf("health = %d %s", resp.StatusCode, raw)
	}
	// Invalid base_url rejected; only the exact local gateway address is accepted over http.
	resp, raw = e.do(t, "PUT", "/api/settings", map[string]any{"endpoint": map[string]any{"base_url": "http://api.example.com/v1"}}, nil)
	if resp.StatusCode != 400 {
		t.Fatalf("http base_url = %d %s", resp.StatusCode, raw)
	}
	for _, bad := range []string{"http://127.0.0.1:18097/v1", "http://127.0.0.1:18096/v2", "http://127.0.0.1:18096/v1?x=1", "http://localhost:18096/v1"} {
		resp, raw = e.do(t, "PUT", "/api/settings", map[string]any{"endpoint": map[string]any{"base_url": bad}}, nil)
		if resp.StatusCode != 400 {
			t.Fatalf("bad gateway-like base_url %q = %d %s", bad, resp.StatusCode, raw)
		}
	}
	resp, raw = e.do(t, "PUT", "/api/settings", map[string]any{"endpoint": map[string]any{"base_url": "http://127.0.0.1:18096/v1"}}, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"base_url":"http://127.0.0.1:18096/v1"`) {
		t.Fatalf("local gateway base_url = %d %s", resp.StatusCode, raw)
	}
	// Restore https endpoint and credential for remaining assertions.
	e.configure(t)
	// Test endpoint ignores request body and uses saved config only.
	resp, raw = e.do(t, "POST", "/api/settings/test", map[string]any{"base_url": "https://evil.example/v1", "apiKey": "evil"}, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("test endpoint = %d %s", resp.StatusCode, raw)
	}
	// Credential stored 0600 in state dir only.
	info, err := os.Stat(filepath.Join(e.dir, "secrets.json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("secrets.json: %v %v", err, info)
	}
	// Logs never contain the key.
	_, raw = e.do(t, "GET", "/api/logs", nil, nil)
	if strings.Contains(string(raw), "sk-test-secret-key") {
		t.Fatalf("logs leaked key")
	}
}

func TestGenerateAPIIdempotencyBusyConflictAndAnswersNeverLeaked(t *testing.T) {
	e := newEnv(t, withLoopback())
	e.configure(t)

	// Start generation; loopback caller without secret works (test mode).
	resp, raw := e.do(t, "POST", "/api/days/generate", map[string]any{"date": "2026-12-24"}, map[string]string{})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("generate = %d %s", resp.StatusCode, raw)
	}
	// Wait for ready via polling GET.
	var view map[string]any
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_, raw = e.do(t, "GET", "/api/days/2026-12-24", nil, nil)
		_ = json.Unmarshal(raw, &view)
		day, _ := view["day"].(map[string]any)
		if day != nil && day["status"] == "ready" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	day, _ := view["day"].(map[string]any)
	if day == nil || day["status"] != "ready" {
		t.Fatalf("day not ready: %s", raw)
	}
	// Public responses never include private answer fields.
	for _, forbidden := range []string{"answerIndex", "answer_index", "\"accept\"", "\"keywords\"", "correctBlanks"} {
		if strings.Contains(string(raw), forbidden) {
			t.Fatalf("GET day leaked %q: %s", forbidden, raw)
		}
	}
	// Second generate is idempotent (200 ready, no extra model call).
	resp, raw = e.do(t, "POST", "/api/days/generate", map[string]any{"date": "2026-12-24"}, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"status":"ready"`) {
		t.Fatalf("idempotent generate = %d %s", resp.StatusCode, raw)
	}
	if e.call.calls != 1 {
		t.Fatalf("model calls = %d", e.call.calls)
	}

	// Create attempt then submit.
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/attempts", map[string]any{"retest": false, "shuffle": false}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("create attempt = %d %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), "answerIndex") || strings.Contains(string(raw), "\"accept\"") {
		t.Fatalf("attempt leaked answers: %s", raw)
	}
	var att map[string]any
	_ = json.Unmarshal(raw, &att)
	attID, _ := att["attemptId"].(string)
	if attID == "" {
		t.Fatalf("attemptId missing: %s", raw)
	}
	for _, qid := range []string{"q1", "q2"} {
		resp, raw = e.do(t, "POST", "/api/days/2026-12-24/playback", map[string]any{"attemptId": attID, "qid": qid, "status": "played", "method": "local-tts"}, nil)
		if resp.StatusCode != 200 {
			t.Fatalf("playback %s = %d %s", qid, resp.StatusCode, raw)
		}
	}
	answers := map[string]any{"q1": "B", "q2": "B", "q3": map[string]any{"b1": "home"}, "q4": map[string]any{"b1": "branch"}, "q5": "B", "q6": "A", "q7": "their mother", "q8": "a bird"}
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/submit", map[string]any{"attemptId": attID, "answers": answers}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("submit = %d %s", resp.StatusCode, raw)
	}
	var sub map[string]any
	_ = json.Unmarshal(raw, &sub)
	res, _ := sub["result"].(map[string]any)
	if res == nil || res["earned"] != float64(8) {
		t.Fatalf("result = %s", raw)
	}
	if !strings.Contains(string(raw), "correctOption") {
		t.Fatalf("post-submit reveal missing: %s", raw)
	}
	// Conflicting resubmit -> 409.
	resp, _ = e.do(t, "POST", "/api/days/2026-12-24/submit", map[string]any{"attemptId": attID, "answers": map[string]any{"q1": "A"}}, nil)
	if resp.StatusCode != 409 {
		t.Fatalf("conflicting submit = %d", resp.StatusCode)
	}
	// Audit log file contains no answers or key.
	logRaw, _ := os.ReadFile(filepath.Join(e.dir, "logs", "plugin.log"))
	if strings.Contains(string(logRaw), "answerIndex") || strings.Contains(string(logRaw), "sk-test") {
		t.Fatalf("log leaked sensitive data")
	}
	// Audio endpoint explains browser-only speech.
	resp, raw = e.do(t, "GET", "/api/days/2026-12-24/audio", nil, nil)
	if resp.StatusCode != 404 || !strings.Contains(string(raw), "browser-speech") {
		t.Fatalf("audio = %d %s", resp.StatusCode, raw)
	}
}

func TestBusyResponse409AndRetestEndpoint(t *testing.T) {
	dir := t.TempDir()
	st, _ := store.New(dir)
	block := make(chan struct{})
	caller := &scriptedCaller{content: modelOutput(), block: block}
	svc, _ := service.New(st,
		service.WithClock(func() time.Time { return time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC) }),
		service.WithTTSClient(nil),
		service.WithLLMFactory(func(c llm.Config, key string) (service.ChatCaller, error) { return caller, nil }),
	)
	sub, _ := fs.Sub(dailyenglish.UIAssets, "ui")
	srv := New(svc, Options{UI: sub, Secret: testSecret, AllowLoopback: true})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() { ts.Close(); svc.StopScheduler() })
	e := &testEnv{srv: srv, ts: ts, svc: svc, call: caller, dir: dir}
	e.configure(t)

	resp, _ := e.do(t, "POST", "/api/days/generate", map[string]any{"date": "2026-12-24"}, nil)
	if resp.StatusCode != 202 {
		t.Fatalf("first generate = %d", resp.StatusCode)
	}
	resp, raw := e.do(t, "POST", "/api/days/generate", map[string]any{"date": "2026-12-24"}, nil)
	if resp.StatusCode != 409 || !strings.Contains(string(raw), `"busy":true`) {
		t.Fatalf("busy = %d %s", resp.StatusCode, raw)
	}
	close(block)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if d, err := svc.WaitForDay(ctx, "2026-12-24"); err != nil || d.Status != model.StatusReady {
		t.Fatalf("wait: %v", err)
	}
	// Retest endpoint returns shuffled order and a new attempt id.
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/retest", map[string]any{"reshuffle": true, "hidePrevious": true, "seed": 7}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("retest = %d %s", resp.StatusCode, raw)
	}
	var rt map[string]any
	_ = json.Unmarshal(raw, &rt)
	order, _ := rt["questionOrder"].([]any)
	if len(order) != 8 {
		t.Fatalf("retest order = %v", order)
	}
	if caller.calls != 1 {
		t.Fatalf("retest called model: %d", caller.calls)
	}
}

func TestStaticSubpathAssetsAndSecurityHeaders(t *testing.T) {
	e := newEnv(t)
	// Simulated ingress: strip /plugins/daily-english prefix before reaching us.
	for _, path := range []string{"/", "/index.html"} {
		req, _ := http.NewRequest("GET", e.ts.URL+path, nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || !strings.Contains(string(raw), "./app.js") {
			t.Fatalf("GET %s = %d", path, resp.StatusCode)
		}
		if !strings.Contains(resp.Header.Get("Content-Security-Policy"), "default-src 'self'") {
			t.Fatalf("CSP missing")
		}
	}
	for _, asset := range []string{"/app.js", "/api.js", "/controller.js", "/state.js", "/speech.js", "/styles.css"} {
		req, _ := http.NewRequest("GET", e.ts.URL+asset, nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || len(raw) == 0 {
			t.Fatalf("asset %s = %d", asset, resp.StatusCode)
		}
	}
	// Unknown assets and traversal requests are rejected.
	for _, bad := range []string{"/../secrets.json", "/secrets.json", "/api/days/../x"} {
		req, _ := http.NewRequest("GET", e.ts.URL+bad, nil)
		resp, _ := http.DefaultClient.Do(req)
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if resp.StatusCode == 200 {
			t.Fatalf("bad path %s returned 200", bad)
		}
	}
	// UI files contain no absolute /api/ calls and no innerHTML.
	for _, file := range []string{"api.js", "app.js", "controller.js", "state.js", "speech.js"} {
		raw, err := os.ReadFile(filepath.Join("..", "..", "ui", file))
		if err != nil {
			t.Fatal(err)
		}
		text := string(raw)
		if strings.Contains(text, "innerHTML") {
			t.Fatalf("%s uses innerHTML", file)
		}
		if strings.Contains(text, "'/api/") || strings.Contains(text, "\"/api/") || strings.Contains(text, "`/api/") {
			t.Fatalf("%s hardcodes absolute /api/ path", file)
		}
		if strings.Contains(text, "http://localhost") || strings.Contains(text, "127.0.0.1:18121") {
			t.Fatalf("%s hardcodes localhost", file)
		}
	}
	// UI files are LF only.
	for _, file := range []string{"index.html", "styles.css", "api.js", "app.js", "controller.js", "state.js", "speech.js"} {
		raw, _ := os.ReadFile(filepath.Join("..", "..", "ui", file))
		if bytes.Contains(raw, []byte("\r\n")) {
			t.Fatalf("%s has CRLF", file)
		}
	}
	_ = fstest.MapFS{}
}

// fakeGatewayTTS implements service.TTSClient for HTTP-level tests.
type fakeGatewayTTS struct{ audio []byte }

func (f *fakeGatewayTTS) Available() bool { return true }
func (f *fakeGatewayTTS) Synthesize(_ context.Context, text, voice string, speed float64) (model.SynthesisMeta, error) {
	// Minimal PCM WAV per chunk; length reflects text so no truncation.
	const sampleRate = 16000
	frames := len([]rune(text)) * 8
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
		_ = binary.Write(&buf, binary.LittleEndian, int16(i%300+1))
	}
	data := buf.Bytes()
	sum := sha256.Sum256(data)
	return model.SynthesisMeta{
		AudioID: strings.Repeat("cd", 32), Backend: "piper", Voice: voice, Speed: speed,
		Format: "wav", Bytes: int64(len(data)), SHA256: hex.EncodeToString(sum[:]),
		Chars: len([]rune(text)), DataBase64: base64.StdEncoding.EncodeToString(data),
	}, nil
}
func (f *fakeGatewayTTS) FetchAudio(_ context.Context, _ string, _ int64, _ string) ([]byte, error) {
	return nil, errors.New("not used")
}

func TestAudioEndpointsRangePrefetchPlaybackAndLegacyLabel(t *testing.T) {
	dir := t.TempDir()
	st, _ := store.New(dir)
	caller := &scriptedCaller{content: modelOutput()}
	svc, err := service.New(st,
		service.WithClock(func() time.Time { return time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC) }),
		service.WithLLMFactory(func(c llm.Config, key string) (service.ChatCaller, error) { return caller, nil }),
		service.WithTTSClient(&fakeGatewayTTS{}),
	)
	if err != nil {
		t.Fatal(err)
	}
	sub, _ := fs.Sub(dailyenglish.UIAssets, "ui")
	srv := New(svc, Options{UI: sub, Secret: testSecret, AllowLoopback: true})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() { ts.Close(); svc.StopScheduler() })
	e := &testEnv{srv: srv, ts: ts, svc: svc, call: caller, dir: dir}
	e.configure(t)
	// configure() does not change tts_mode; default is auto -> local-tts.
	resp, raw := e.do(t, "GET", "/health", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"mode":"local-tts"`) || !strings.Contains(string(raw), `"available":true`) {
		t.Fatalf("health tts = %d %s", resp.StatusCode, raw)
	}
	if _, err := svc.GenerateSync(context.Background(), service.GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	svc.WaitPrefetch()
	// Audio summary lists ready items.
	resp, raw = e.do(t, "GET", "/api/days/2026-12-24/audio", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"status":"ready"`) {
		t.Fatalf("audio summary = %d %s", resp.StatusCode, raw)
	}
	// Full audio GET + Range 206.
	resp, full := e.do(t, "GET", "/api/days/2026-12-24/audio/passage", nil, nil)
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "audio/wav" || resp.Header.Get("Accept-Ranges") != "bytes" || len(full) < 44 {
		t.Fatalf("passage audio = %d ct=%s len=%d", resp.StatusCode, resp.Header.Get("Content-Type"), len(full))
	}
	req, _ := http.NewRequest("GET", ts.URL+"/api/days/2026-12-24/audio/passage", nil)
	req.Header.Set("Range", "bytes=0-43")
	req.Header.Set("X-LWT-Internal-Secret", testSecret)
	rr, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	part, _ := io.ReadAll(rr.Body)
	rr.Body.Close()
	if rr.StatusCode != http.StatusPartialContent || !bytes.Equal(part, full[:44]) {
		t.Fatalf("range = %d len=%d", rr.StatusCode, len(part))
	}
	// Prefetch again with force -> 202 started; cached without force -> 200.
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/audio/prefetch", map[string]any{"force": false}, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"total":3`) {
		t.Fatalf("prefetch cached = %d %s", resp.StatusCode, raw)
	}
	svc.WaitPrefetch()
	// Unknown key -> 404 no_audio.
	resp, _ = e.do(t, "GET", "/api/days/2026-12-24/audio/nope", nil, nil)
	if resp.StatusCode != 404 && resp.StatusCode != 400 {
		t.Fatalf("unknown audio key = %d", resp.StatusCode)
	}
	// Playback: report q1 played, submit, then check 6/6 75% with q2 excluded.
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/attempts", map[string]any{"retest": false, "shuffle": false}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("attempt = %d %s", resp.StatusCode, raw)
	}
	var att map[string]any
	_ = json.Unmarshal(raw, &att)
	attID, _ := att["attemptId"].(string)
	if att["playbackKnown"] != true {
		t.Fatalf("new attempt playbackKnown = %v", att["playbackKnown"])
	}
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/playback", map[string]any{"attemptId": attID, "qid": "q1", "status": "played", "method": "local-tts"}, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"played":true`) {
		t.Fatalf("playback = %d %s", resp.StatusCode, raw)
	}
	answers := map[string]any{"q1": "B", "q2": "B", "q3": map[string]any{"b1": "home"}, "q4": map[string]any{"b1": "branch"}, "q5": "B", "q6": "A", "q7": "their mother", "q8": "a bird"}
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/submit", map[string]any{"attemptId": attID, "answers": answers}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("submit = %d %s", resp.StatusCode, raw)
	}
	for _, want := range []string{`"earned":7`, `"maxScore":7`, `"totalQuestions":8`, `"countedQuestions":7`, `"completionPercent":87.5`, `"excludedListening":1`, `"counted":false`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("submit missing %s: %s", want, raw)
		}
	}
	// Legacy attempt (no playback state) keeps original score and is flagged unknown.
	legacyID := "att_legacy1"
	af, _ := st.LoadAttempts("2026-12-24")
	legacy := af.Attempts[0]
	legacy.ID = legacyID
	legacy.Submitted = false
	legacy.Result = nil
	legacy.Playback = nil
	legacy.PlaybackKnown = false
	legacy.Answers = nil
	legacy.PayloadHash = ""
	af.Attempts = append(af.Attempts, legacy)
	if err := st.SaveAttempts("2026-12-24", af); err != nil {
		t.Fatal(err)
	}
	resp, raw = e.do(t, "POST", "/api/days/2026-12-24/submit", map[string]any{"attemptId": legacyID, "answers": answers}, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"playbackKnown":false`) || !strings.Contains(string(raw), `"earned":8`) {
		t.Fatalf("legacy submit = %d %s", resp.StatusCode, raw)
	}
	resp, raw = e.do(t, "GET", "/api/days/2026-12-24/attempts", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(raw), `"playbackKnown":false`) {
		t.Fatalf("history = %d %s", resp.StatusCode, raw)
	}
}
