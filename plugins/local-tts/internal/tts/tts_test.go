package tts

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
)

func sampleWAV() []byte {
	const sampleRate = 16000
	const frames = 1600 // 0.1s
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
		_ = binary.Write(&buf, binary.LittleEndian, int16(1000+int(float64(i)*50)))
	}
	return buf.Bytes()
}

func writeFakePiper(t *testing.T, samplePath string, exitCode int) string {
	t.Helper()
	dir := t.TempDir()
	script := "#!/bin/sh\n" +
		"out=''\n" +
		"while [ $# -gt 0 ]; do\n" +
		"  case \"$1\" in\n" +
		"    --output_file) out=\"$2\"; shift 2 ;;\n" +
		"    *) shift ;;\n" +
		"  esac\n" +
		"done\n" +
		"cat >/dev/null\n"
	if exitCode != 0 {
		script += "echo 'piper boom' >&2\nexit 1\n"
	} else {
		script += "cp '" + samplePath + "' \"$out\"\n"
	}
	bin := filepath.Join(dir, "piper")
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestPiperEngineSynthesize(t *testing.T) {
	modelDir := t.TempDir()
	sample := filepath.Join(modelDir, "sample.wav")
	if err := os.WriteFile(sample, sampleWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelDir, "en_US-lessac-medium.onnx"), []byte("fake"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelDir, "en_US-lessac-medium.onnx.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	bin := writeFakePiper(t, sample, 0)
	eng := &PiperEngine{Cfg: model.PiperConfig{Binary: bin, ModelDir: modelDir, DefaultVoice: "en_US-lessac-medium", SpeakerID: -1}, TmpDir: t.TempDir()}

	st := eng.Status(context.Background())
	if !st.Available || st.VoiceCount != 1 || st.Online {
		t.Fatalf("unexpected status: %+v", st)
	}
	voices := eng.Voices(context.Background())
	if len(voices) != 1 || voices[0].ID != "en_US-lessac-medium" || voices[0].Lang != "en-US" {
		t.Fatalf("unexpected voices: %+v", voices)
	}
	res, err := eng.Synthesize(context.Background(), "hello world", Options{Voice: "", Speed: 1.25, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("synthesize: %v", err)
	}
	if res.Voice != "en_US-lessac-medium" || res.Backend != model.BackendPiper || res.Format != "wav" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if !bytes.Equal(res.Audio, sampleWAV()) {
		t.Fatalf("audio mismatch")
	}
	// Unknown voice rejected.
	if _, err := eng.Synthesize(context.Background(), "x", Options{Voice: "nope"}); err == nil {
		t.Fatalf("unknown voice accepted")
	}
	// Traversal voice rejected.
	if _, err := eng.Synthesize(context.Background(), "x", Options{Voice: "../en_US-lessac-medium"}); err == nil {
		t.Fatalf("traversal voice accepted")
	}
	// Missing model dir -> not configured.
	eng2 := &PiperEngine{Cfg: model.PiperConfig{Binary: bin, ModelDir: t.TempDir(), SpeakerID: -1}, TmpDir: t.TempDir()}
	if _, err := eng2.Synthesize(context.Background(), "x", Options{}); err == nil {
		t.Fatalf("missing model accepted")
	}
	// Failing piper surfaces error without panic.
	binFail := writeFakePiper(t, sample, 1)
	eng3 := &PiperEngine{Cfg: model.PiperConfig{Binary: binFail, ModelDir: modelDir, DefaultVoice: "en_US-lessac-medium", SpeakerID: -1}, TmpDir: t.TempDir()}
	if _, err := eng3.Synthesize(context.Background(), "x", Options{}); err == nil || !strings.Contains(err.Error(), "Piper") {
		t.Fatalf("expected piper failure, got %v", err)
	}
}

func TestOpenAIEngineLocalAndOnline(t *testing.T) {
	wav := sampleWAV()
	var gotPath, gotAuth string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &gotBody)
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(wav)
	}))
	defer srv.Close()

	// Local backend (loopback).
	local := &OpenAIEngine{Cfg: OpenAIConfig{Local: true, BaseURL: srv.URL + "/v1", Model: "kokoro", DefaultVoice: "af_heart"}, Timeout: 5 * time.Second}
	res, err := local.Synthesize(context.Background(), "hello", Options{Speed: 1.1})
	if err != nil {
		t.Fatalf("local synthesize: %v", err)
	}
	if gotPath != "/v1/audio/speech" || gotBody["model"] != "kokoro" || gotBody["voice"] != "af_heart" || gotBody["input"] != "hello" || gotBody["response_format"] != "wav" {
		t.Fatalf("unexpected request: path=%s body=%v", gotPath, gotBody)
	}
	if gotAuth != "" {
		t.Fatalf("unexpected auth header: %q", gotAuth)
	}
	if res.Backend != model.BackendLocalOpen || local.Online() || !bytes.Equal(res.Audio, wav) {
		t.Fatalf("unexpected result: %+v", res)
	}

	// Online backend with AllowLoop for tests, key required.
	online := &OpenAIEngine{Cfg: OpenAIConfig{Local: false, BaseURL: srv.URL + "/v1", Model: "tts-1", DefaultVoice: "alloy", APIKey: "sk-proj-test-secret-key-1234567890", AllowLoop: true}, Timeout: 5 * time.Second}
	if _, err := online.Synthesize(context.Background(), "hello", Options{}); err != nil {
		t.Fatalf("online synthesize: %v", err)
	}
	if gotAuth != "Bearer sk-proj-test-secret-key-1234567890" {
		t.Fatalf("auth header not sent")
	}
	onlineNoKey := &OpenAIEngine{Cfg: OpenAIConfig{Local: false, BaseURL: srv.URL + "/v1", AllowLoop: true}, Timeout: 5 * time.Second}
	if _, err := onlineNoKey.Synthesize(context.Background(), "hello", Options{}); err == nil {
		t.Fatalf("missing key accepted")
	}
	// Without AllowLoop, loopback is rejected at validation.
	strict := &OpenAIEngine{Cfg: OpenAIConfig{Local: false, BaseURL: srv.URL + "/v1"}}
	if _, err := strict.Synthesize(context.Background(), "hello", Options{}); err == nil {
		t.Fatalf("strict online loopback accepted")
	}
	// Local engine refuses non-loopback.
	badLocal := &OpenAIEngine{Cfg: OpenAIConfig{Local: true, BaseURL: "http://192.0.2.2:8880/v1"}}
	if _, err := badLocal.Synthesize(context.Background(), "hello", Options{}); err == nil {
		t.Fatalf("non-loopback local accepted")
	}
	// Error sanitisation: upstream echoes key; it must be scrubbed.
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		_, _ = w.Write([]byte("bad key sk-proj-test-secret-key-1234567890"))
	}))
	defer errSrv.Close()
	errEng := &OpenAIEngine{Cfg: OpenAIConfig{Local: false, BaseURL: errSrv.URL + "/v1", APIKey: "sk-proj-test-secret-key-1234567890", AllowLoop: true}, Timeout: 5 * time.Second}
	_, err = errEng.Synthesize(context.Background(), "hello", Options{})
	if err == nil || strings.Contains(err.Error(), "sk-proj-test-secret-key-1234567890") {
		t.Fatalf("secret leaked or no error: %v", err)
	}
}

func TestAzureEngineSynthesize(t *testing.T) {
	wav := sampleWAV()
	var gotBody, gotKey, gotFormat, gotCT string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		gotBody = string(raw)
		gotKey = r.Header.Get("Ocp-Apim-Subscription-Key")
		gotFormat = r.Header.Get("X-Microsoft-OutputFormat")
		gotCT = r.Header.Get("Content-Type")
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(wav)
	}))
	defer srv.Close()

	eng := &AzureEngine{Endpoint: srv.URL + "/cognitiveservices/v1", DefaultVoice: "en-US-JennyNeural", APIKey: "azure-test-key-123456", AllowLoop: true, Timeout: 5 * time.Second}
	res, err := eng.Synthesize(context.Background(), "Hello <world> & friends", Options{Voice: "en-US-GuyNeural", Speed: 1.2})
	if err != nil {
		t.Fatalf("azure synthesize: %v", err)
	}
	if res.Backend != model.BackendAzure || !bytes.Equal(res.Audio, wav) {
		t.Fatalf("unexpected result: %+v", res)
	}
	if gotKey != "azure-test-key-123456" || gotCT != "application/ssml+xml" || gotFormat != "riff-24khz-16bit-mono-pcm" {
		t.Fatalf("unexpected headers: key=%q ct=%q fmt=%q", gotKey, gotCT, gotFormat)
	}
	if !strings.Contains(gotBody, "<voice name='en-US-GuyNeural'>") || !strings.Contains(gotBody, "rate='+20%'") || !strings.Contains(gotBody, "&lt;world&gt; &amp; friends") {
		t.Fatalf("unexpected ssml: %s", gotBody)
	}
	// Invalid voice rejected.
	if _, err := eng.Synthesize(context.Background(), "x", Options{Voice: "bad voice<>"}); err == nil {
		t.Fatalf("invalid voice accepted")
	}
	// Missing key rejected.
	noKey := &AzureEngine{Endpoint: srv.URL + "/cognitiveservices/v1", AllowLoop: true}
	if _, err := noKey.Synthesize(context.Background(), "x", Options{}); err == nil {
		t.Fatalf("missing key accepted")
	}
	// Region derivation without endpoint (validation only via Status).
	st := (&AzureEngine{Region: "eastasia"}).Status(context.Background())
	if st.Configured || !strings.Contains(st.Detail, "Key") {
		t.Fatalf("unexpected status: %+v", st)
	}
	badRegion := &AzureEngine{Region: "bad region!"}
	if st := badRegion.Status(context.Background()); st.Configured {
		t.Fatalf("bad region accepted")
	}
}
