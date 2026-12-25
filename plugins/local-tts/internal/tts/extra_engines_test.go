package tts

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
)

// writeFakeBin writes an executable shell script into a temp dir.
func writeFakeBin(t *testing.T, name, script string) string {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestKokoroEngineSynthesize(t *testing.T) {
	modelDir := t.TempDir()
	sample := filepath.Join(modelDir, "sample.wav")
	if err := os.WriteFile(sample, sampleWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"kokoro-v1.0.onnx", "voices-v1.0.bin"} {
		if err := os.WriteFile(filepath.Join(modelDir, f), []byte("fake"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Fake python: record argv/stdin, then copy the sample WAV to argv[7] (outPath).
	logPath := filepath.Join(t.TempDir(), "args.txt")
	py := writeFakeBin(t, "python3", `
out=""
n=0
for a in "$@"; do
  n=$((n+1))
  if [ "$n" -eq 6 ]; then out="$a"; fi
done
echo "$@" > '`+logPath+`'
cat >/dev/null
cp '`+sample+`' "$out"
`)
	tracker := NewProcTracker()
	eng := &KokoroEngine{
		Cfg: model.KokoroConfig{
			Python: py, ModelDir: modelDir, ModelFile: "kokoro-v1.0.onnx", VoicesFile: "voices-v1.0.bin", DefaultVoice: "af_heart",
		},
		TmpDir:  t.TempDir(),
		Tracker: tracker,
	}
	st := eng.Status(context.Background())
	if !st.Available || st.Online || st.VoiceCount == 0 {
		t.Fatalf("unexpected status: %+v", st)
	}
	res, err := eng.Synthesize(context.Background(), "hello kokoro", Options{Voice: "bf_emma", Speed: 1.1, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("kokoro synthesize: %v", err)
	}
	if res.Backend != model.BackendKokoro || res.Voice != "bf_emma" || res.Format != "wav" || !bytes.Equal(res.Audio, sampleWAV()) {
		t.Fatalf("unexpected result: %+v", res)
	}
	args, _ := os.ReadFile(logPath)
	if !strings.Contains(string(args), "-I") || !strings.Contains(string(args), "bf_emma") || !strings.Contains(string(args), "en-GB") {
		t.Fatalf("unexpected python argv: %s", args)
	}
	// Process exited: tracker must report no running child.
	if n, _ := tracker.Stats(model.BackendKokoro); n != 0 {
		t.Fatalf("tracker still reports %d running", n)
	}
	// Invalid voice, missing model files, path traversal.
	if _, err := eng.Synthesize(context.Background(), "x", Options{Voice: "../bad"}); err == nil {
		t.Fatalf("bad voice accepted")
	}
	engMissing := &KokoroEngine{Cfg: model.KokoroConfig{Python: py, ModelDir: t.TempDir(), ModelFile: "kokoro-v1.0.onnx", VoicesFile: "voices-v1.0.bin"}, TmpDir: t.TempDir()}
	if _, err := engMissing.Synthesize(context.Background(), "x", Options{}); err == nil {
		t.Fatalf("missing model accepted")
	}
	engTraversal := &KokoroEngine{Cfg: model.KokoroConfig{Python: py, ModelDir: modelDir, ModelFile: "../../etc/passwd", VoicesFile: "voices-v1.0.bin"}, TmpDir: t.TempDir()}
	if _, err := engTraversal.Synthesize(context.Background(), "x", Options{}); err == nil {
		t.Fatalf("traversal model accepted")
	}
	// Failing python surfaces an error.
	pyFail := writeFakeBin(t, "python3", "echo 'kokoro boom' >&2\nexit 1\n")
	engFail := &KokoroEngine{Cfg: model.KokoroConfig{Python: pyFail, ModelDir: modelDir, ModelFile: "kokoro-v1.0.onnx", VoicesFile: "voices-v1.0.bin"}, TmpDir: t.TempDir()}
	if _, err := engFail.Synthesize(context.Background(), "x", Options{}); err == nil || !strings.Contains(err.Error(), "Kokoro") {
		t.Fatalf("expected kokoro failure, got %v", err)
	}
}

func TestKokoroEngineTimeoutKillsProcessTree(t *testing.T) {
	modelDir := t.TempDir()
	for _, f := range []string{"kokoro-v1.0.onnx", "voices-v1.0.bin"} {
		if err := os.WriteFile(filepath.Join(modelDir, f), []byte("fake"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	py := writeFakeBin(t, "python3", "sleep 30\n")
	tracker := NewProcTracker()
	eng := &KokoroEngine{Cfg: model.KokoroConfig{Python: py, ModelDir: modelDir, ModelFile: "kokoro-v1.0.onnx", VoicesFile: "voices-v1.0.bin"}, TmpDir: t.TempDir(), Tracker: tracker}
	start := time.Now()
	_, err := eng.Synthesize(context.Background(), "x", Options{Timeout: 300 * time.Millisecond})
	if err == nil {
		t.Fatalf("expected timeout")
	}
	if time.Since(start) > 4*time.Second {
		t.Fatalf("timeout took too long: %v", time.Since(start))
	}
	if n, _ := tracker.Stats(model.BackendKokoro); n != 0 {
		t.Fatalf("child still tracked after timeout")
	}
}

func TestEdgeEngineSynthesize(t *testing.T) {
	modelDir := t.TempDir()
	sample := filepath.Join(modelDir, "sample.wav")
	if err := os.WriteFile(sample, sampleWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(t.TempDir(), "edge-args.txt")
	// Fake edge-tts: record args, write a dummy mp3 to --write-media.
	edge := writeFakeBin(t, "edge-tts", `
echo "$@" > '`+logPath+`'
media=""
while [ $# -gt 0 ]; do
  case "$1" in
    --write-media) media="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'ID3fake' > "$media"
`)
	ffmpeg := writeFakeBin(t, "ffmpeg", `
out=""
prev=""
for a in "$@"; do prev="$out"; out="$a"; done
cp '`+sample+`' "$out"
`)
	cfg := model.EdgeTTSConfig{Binary: edge, FFmpeg: ffmpeg, DefaultVoice: "en-US-JennyNeural", Enabled: true}
	eng := &EdgeEngine{Cfg: cfg, TmpDir: t.TempDir(), Tracker: NewProcTracker()}
	st := eng.Status(context.Background())
	if !st.Available || !st.Online || st.VoiceCount == 0 {
		t.Fatalf("unexpected status: %+v", st)
	}
	res, err := eng.Synthesize(context.Background(), "hello edge", Options{Voice: "zh-CN-XiaoxiaoNeural", Speed: 1.2, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("edge synthesize: %v", err)
	}
	if res.Backend != model.BackendEdgeTTS || res.Format != "wav" || !bytes.Equal(res.Audio, sampleWAV()) {
		t.Fatalf("unexpected result: %+v", res)
	}
	args, _ := os.ReadFile(logPath)
	if !strings.Contains(string(args), "--voice zh-CN-XiaoxiaoNeural") || !strings.Contains(string(args), "--rate=+20%") {
		t.Fatalf("unexpected edge argv: %s", args)
	}
	// Disabled by default: Status not available and Synthesize refuses.
	off := &EdgeEngine{Cfg: model.EdgeTTSConfig{Binary: edge, FFmpeg: ffmpeg, DefaultVoice: "en-US-JennyNeural"}}
	if st := off.Status(context.Background()); st.Available || st.Configured {
		t.Fatalf("disabled edge reported ready: %+v", st)
	}
	if _, err := off.Synthesize(context.Background(), "x", Options{}); err == nil {
		t.Fatalf("disabled edge synthesized")
	} else if _, ok := err.(*model.OnlineDisabledError); !ok {
		t.Fatalf("expected OnlineDisabledError, got %v", err)
	}
	// Invalid voice and missing ffmpeg.
	if _, err := eng.Synthesize(context.Background(), "x", Options{Voice: "bad voice"}); err == nil {
		t.Fatalf("bad voice accepted")
	}
	engNoFF := &EdgeEngine{Cfg: model.EdgeTTSConfig{Binary: edge, FFmpeg: filepath.Join(t.TempDir(), "missing"), DefaultVoice: "en-US-JennyNeural", Enabled: true}, TmpDir: t.TempDir()}
	if _, err := engNoFF.Synthesize(context.Background(), "x", Options{}); err == nil {
		t.Fatalf("missing ffmpeg accepted")
	}
}
