package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/service"
	"linuxwebtool.local/local-tts/internal/store"
	"linuxwebtool.local/local-tts/internal/tts"
)

const testSecret = "platform-internal-secret-for-tests"

func testWAV() []byte {
	const sampleRate = 16000
	frames := 3200 // 0.2s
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
		_ = binary.Write(&buf, binary.LittleEndian, int16(300+i))
	}
	return buf.Bytes()
}

type stubEngine struct {
	name  string
	audio []byte
}

func (s *stubEngine) Name() string { return s.name }
func (s *stubEngine) Online() bool { return false }
func (s *stubEngine) Voices(context.Context) []model.Voice {
	return []model.Voice{{ID: "v1", Label: "Voice 1", Lang: "en-US"}}
}
func (s *stubEngine) Status(context.Context) model.BackendStatus {
	return model.BackendStatus{Name: s.name, Available: true, Configured: true, VoiceCount: 1}
}
func (s *stubEngine) Synthesize(_ context.Context, text string, opts tts.Options) (tts.Result, error) {
	return tts.Result{Audio: s.audio, ContentType: "audio/wav", Format: "wav", Voice: opts.Voice, Backend: s.name, DurationMs: 10}, nil
}

type testEnv struct {
	srv *Server
	ts  *httptest.Server
	svc *service.Service
}

func newEnv(t *testing.T, allowLoopback bool) *testEnv {
	t.Helper()
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	audio := testWAV()
	svc, err := service.New(st, service.Options{
		Now: func() time.Time { return time.Date(2026, 12, 25, 8, 0, 0, 0, time.UTC) },
		EngineFactory: func(_ *service.Service, backend string) (tts.Engine, error) {
			return &stubEngine{name: backend, audio: audio}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ui := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><title>local-tts</title>")},
		"app.js":     {Data: []byte("export const ok = true;")},
	}
	srv := New(svc, Options{UI: ui, Secret: testSecret, AllowLoopback: allowLoopback})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &testEnv{srv: srv, ts: ts, svc: svc}
}

func (e *testEnv) do(t *testing.T, method, path string, body any, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			rd = strings.NewReader(v)
		default:
			b, _ := json.Marshal(v)
			rd = bytes.NewReader(b)
		}
	}
	req, err := http.NewRequest(method, e.ts.URL+path, rd)
	if err != nil {
		t.Fatal(err)
	}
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
	return resp, raw
}

func authH() map[string]string { return map[string]string{"X-LWT-Internal-Secret": testSecret} }

func TestAuthAndPluginCallerRestrictions(t *testing.T) {
	e := newEnv(t, false)

	// Anonymous access to health/API is rejected.
	for _, p := range []string{"/health", "/api/health", "/api/status", "/api/settings", "/api/voices"} {
		resp, _ := e.do(t, "GET", p, nil, nil)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s anonymous = %d", p, resp.StatusCode)
		}
	}
	// Wrong secret rejected.
	resp, _ := e.do(t, "GET", "/api/status", nil, map[string]string{"X-LWT-Internal-Secret": "wrong"})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong secret = %d", resp.StatusCode)
	}
	// Static assets are public and deep links fall back to index.html.
	for _, p := range []string{"/", "/index.html", "/voices/af_heart", "/status"} {
		resp, raw := e.do(t, "GET", p, nil, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "local-tts") {
			t.Fatalf("static %s = %d %s", p, resp.StatusCode, raw)
		}
	}
	// Unknown static asset rejected.
	resp, _ = e.do(t, "GET", "/../config.json", nil, nil)
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("traversal served")
	}

	// Trusted plugin caller may synthesize / read voices / audio.
	h := authH()
	h["X-LWT-Caller-Plugin"] = "daily-english"
	resp, raw := e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: "hello", Voice: "v1"}, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("plugin synthesize = %d %s", resp.StatusCode, raw)
	}
	var meta model.SynthesisMeta
	if err := json.Unmarshal(raw, &meta); err != nil || meta.AudioID == "" {
		t.Fatalf("bad synth meta: %v %s", err, raw)
	}
	resp, _ = e.do(t, "GET", "/api/voices", nil, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("plugin voices = %d", resp.StatusCode)
	}
	// Plugin caller cannot read settings, write settings, clear cache, logs.
	for _, tc := range []struct{ method, path string }{
		{"GET", "/api/settings"},
		{"PUT", "/api/settings"},
		{"GET", "/api/credentials"},
		{"PUT", "/api/credentials/openai"},
		{"DELETE", "/api/cache"},
		{"GET", "/api/logs"},
	} {
		resp, _ := e.do(t, tc.method, tc.path, map[string]any{"apiKey": "x"}, h)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("plugin caller %s %s = %d, want 403", tc.method, tc.path, resp.StatusCode)
		}
	}
	// Invalid caller header also blocked.
	h2 := authH()
	h2["X-LWT-Caller-Plugin"] = "../evil"
	resp, _ = e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: "hello"}, h2)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("invalid caller = %d", resp.StatusCode)
	}
	// Platform session (no caller header) can manage settings.
	resp, raw = e.do(t, "PUT", "/api/settings", map[string]any{"maxChars": 500}, authH())
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"maxChars":500`) {
		t.Fatalf("platform settings = %d %s", resp.StatusCode, raw)
	}
	// Credential write never echoes plaintext.
	resp, raw = e.do(t, "PUT", "/api/credentials/openai", map[string]any{"apiKey": "sk-proj-test-secret-key-1234567890"}, authH())
	if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), "sk-proj-test-secret-key-1234567890") {
		t.Fatalf("credential response = %d %s", resp.StatusCode, raw)
	}
	if !strings.Contains(string(raw), `"maskedTail":"7890"`) {
		t.Fatalf("masked tail missing: %s", raw)
	}
	// Response headers security.
	resp, _ = e.do(t, "GET", "/api/status", nil, authH())
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("missing security headers")
	}
}

func TestCSRFProtection(t *testing.T) {
	e := newEnv(t, false)
	h := authH()
	h["Sec-Fetch-Site"] = "cross-site"
	resp, _ := e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: "hello"}, h)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-site write = %d", resp.StatusCode)
	}
	h = authH()
	h["Origin"] = "https://evil.example.com"
	resp, _ = e.do(t, "PUT", "/api/settings", map[string]any{"maxChars": 500}, h)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin write = %d", resp.StatusCode)
	}
	h = authH()
	h["Origin"] = e.ts.URL
	resp, _ = e.do(t, "PUT", "/api/settings", map[string]any{"maxChars": 500}, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("same-origin write = %d", resp.StatusCode)
	}
}

func TestAudioRangeAndCacheFlow(t *testing.T) {
	e := newEnv(t, false)
	h := authH()
	h["X-LWT-Caller-Plugin"] = "daily-english"
	resp, raw := e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: "range test", Voice: "v1", Speed: 1}, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("synth = %d %s", resp.StatusCode, raw)
	}
	var meta model.SynthesisMeta
	_ = json.Unmarshal(raw, &meta)
	full := testWAV()
	if meta.Bytes != int64(len(full)) {
		t.Fatalf("bytes = %d, want %d", meta.Bytes, len(full))
	}

	// Full GET.
	resp, body := e.do(t, "GET", "/api/audio/"+meta.AudioID, nil, h)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "audio/wav" || resp.Header.Get("Accept-Ranges") != "bytes" || !bytes.Equal(body, full) {
		t.Fatalf("full audio = %d ct=%s len=%d", resp.StatusCode, resp.Header.Get("Content-Type"), len(body))
	}
	// Range request returns 206 with the exact slice.
	hr := authH()
	hr["Range"] = "bytes=10-29"
	resp, part := e.do(t, "GET", "/api/audio/"+meta.AudioID, nil, hr)
	if resp.StatusCode != http.StatusPartialContent || !bytes.Equal(part, full[10:30]) {
		t.Fatalf("range = %d len=%d body=%v", resp.StatusCode, len(part), part)
	}
	if cr := resp.Header.Get("Content-Range"); !strings.HasPrefix(cr, "bytes 10-29/") {
		t.Fatalf("content-range = %q", cr)
	}
	// HEAD returns headers without body.
	resp, body = e.do(t, "HEAD", "/api/audio/"+meta.AudioID, nil, h)
	if resp.StatusCode != http.StatusOK || len(body) != 0 {
		t.Fatalf("head = %d len=%d", resp.StatusCode, len(body))
	}
	// Unknown id -> 404; malformed id -> 400.
	resp, _ = e.do(t, "GET", "/api/audio/"+strings.Repeat("a", 64), nil, h)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown id = %d", resp.StatusCode)
	}
	resp, _ = e.do(t, "GET", "/api/audio/..%2f..%2fetc%2fpasswd", nil, h)
	if resp.StatusCode != http.StatusBadRequest && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("malformed id = %d", resp.StatusCode)
	}
	// Clear cache via platform session removes audio.
	resp, _ = e.do(t, "DELETE", "/api/cache", nil, authH())
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("clear cache = %d", resp.StatusCode)
	}
	resp, _ = e.do(t, "GET", "/api/audio/"+meta.AudioID, nil, h)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("audio after clear = %d", resp.StatusCode)
	}
}

func TestErrorMappingAndHealth(t *testing.T) {
	e := newEnv(t, false)
	h := authH()
	// Too-long text -> 413.
	resp, raw := e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: strings.Repeat("a", 1201)}, h)
	if resp.StatusCode != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "too_long") {
		t.Fatalf("too long = %d %s", resp.StatusCode, raw)
	}
	// Online disabled -> 403.
	resp, raw = e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: "hi", Backend: "openai-compatible"}, h)
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), "online_disabled") {
		t.Fatalf("online disabled = %d %s", resp.StatusCode, raw)
	}
	// Empty text -> 400.
	resp, _ = e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: "  "}, h)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty text = %d", resp.StatusCode)
	}
	// Unknown API route -> 404 JSON.
	resp, _ = e.do(t, "GET", "/api/nope", nil, h)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown api = %d", resp.StatusCode)
	}
	// Preview works and health/status report default local mode.
	resp, raw = e.do(t, "POST", "/api/preview", model.SynthesizeRequest{Voice: "v1"}, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("preview = %d %s", resp.StatusCode, raw)
	}
	resp, raw = e.do(t, "GET", "/api/health", nil, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health = %d", resp.StatusCode)
	}
	var st model.Status
	if err := json.Unmarshal(raw, &st); err != nil || !st.OK || st.ActiveBackend != "piper" || st.OnlineEnabled {
		t.Fatalf("health body: %s", raw)
	}
	// Logs endpoint available to platform session.
	resp, raw = e.do(t, "GET", "/api/logs", nil, authH())
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "synthesized") {
		t.Fatalf("logs = %d %s", resp.StatusCode, raw)
	}
}

func TestAudioChunkReaderForLargeAudioAndCallerACL(t *testing.T) {
	e := newEnv(t, false)
	h := authH()
	h["X-LWT-Caller-Plugin"] = "daily-english"
	resp, raw := e.do(t, "POST", "/api/synthesize", model.SynthesizeRequest{Text: "chunk test", Voice: "v1", Speed: 1}, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("synth = %d %s", resp.StatusCode, raw)
	}
	var meta model.SynthesisMeta
	_ = json.Unmarshal(raw, &meta)
	full := testWAV()
	// Default chunk size 64 KiB covers the small test WAV in one chunk.
	resp, raw = e.do(t, "GET", "/api/audio/"+meta.AudioID+"/chunk", nil, h)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("chunk = %d %s", resp.StatusCode, raw)
	}
	var ch model.AudioChunk
	if err := json.Unmarshal(raw, &ch); err != nil {
		t.Fatalf("chunk json: %v %s", err, raw)
	}
	decoded, err := base64.StdEncoding.DecodeString(ch.DataBase64)
	if err != nil || !bytes.Equal(decoded, full) || !ch.EOF || ch.TotalBytes != int64(len(full)) || ch.SHA256 != meta.SHA256 {
		t.Fatalf("full chunk mismatch: %+v err=%v", ch, err)
	}
	// Small bounded chunks reassemble exactly.
	var joined []byte
	offset := 0
	for i := 0; i < 200; i++ {
		resp, raw = e.do(t, "GET", "/api/audio/"+meta.AudioID+"/chunk?offset="+itoa(offset)+"&length=64", nil, h)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("chunk %d = %d %s", i, resp.StatusCode, raw)
		}
		_ = json.Unmarshal(raw, &ch)
		part, _ := base64.StdEncoding.DecodeString(ch.DataBase64)
		joined = append(joined, part...)
		offset += len(part)
		if ch.EOF {
			break
		}
	}
	if !bytes.Equal(joined, full) {
		t.Fatalf("reassembled %d bytes, want %d", len(joined), len(full))
	}
	// Bounds validation and unknown audio.
	for _, q := range []string{"?offset=-1", "?length=0", "?length=999999", "?offset=999999"} {
		resp, _ = e.do(t, "GET", "/api/audio/"+meta.AudioID+"/chunk"+q, nil, h)
		if resp.StatusCode == http.StatusOK {
			t.Fatalf("bad chunk query %s returned 200", q)
		}
	}
	resp, _ = e.do(t, "GET", "/api/audio/"+strings.Repeat("a", 64)+"/chunk", nil, h)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown chunk = %d", resp.StatusCode)
	}
	// Plugin caller allowed; anonymous rejected. Cross-plugin ACL is enforced
	// by the host gateway via manifest security.allowedCallers (daily-english).
	resp, _ = e.do(t, "GET", "/api/audio/"+meta.AudioID+"/chunk", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous chunk = %d", resp.StatusCode)
	}
	// Management endpoints remain forbidden for plugin callers.
	resp, _ = e.do(t, "GET", "/api/settings", nil, h)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("plugin caller settings = %d", resp.StatusCode)
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}
