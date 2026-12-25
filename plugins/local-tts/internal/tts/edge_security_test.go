package tts

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
)

func TestEdgeTextNeverAppearsInArgv(t *testing.T) {
	modelDir := t.TempDir()
	sample := filepath.Join(modelDir, "sample.wav")
	if err := os.WriteFile(sample, sampleWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	argLog := filepath.Join(dir, "args.txt")
	textLog := filepath.Join(dir, "text.txt")
	edge := filepath.Join(dir, "edge-tts")
	edgeScript := "#!/bin/sh\n" +
		"echo \"$@\" > '" + argLog + "'\n" +
		"media=''\nfile=''\n" +
		"while [ $# -gt 0 ]; do\n" +
		"  case \"$1\" in\n" +
		"    --write-media) media=\"$2\"; shift 2 ;;\n" +
		"    --file) file=\"$2\"; shift 2 ;;\n" +
		"    *) shift ;;\n" +
		"  esac\n" +
		"done\n" +
		"cp \"$file\" '" + textLog + "'\n" +
		"printf 'ID3fake' > \"$media\"\n"
	if err := os.WriteFile(edge, []byte(edgeScript), 0o755); err != nil {
		t.Fatal(err)
	}
	ffmpeg := writeFakeBin(t, "ffmpeg", "out=''; for a in \"$@\"; do out=\"$a\"; done; cp '"+sample+"' \"$out\"\n")
	eng := &EdgeEngine{Cfg: model.EdgeTTSConfig{Binary: edge, FFmpeg: ffmpeg, DefaultVoice: "en-US-JennyNeural", Enabled: true}, TmpDir: t.TempDir()}
	secretText := "Sensitive classroom sentence 中文秘密文本"
	if _, err := eng.Synthesize(context.Background(), secretText, Options{Voice: "en-US-JennyNeural", Timeout: 5 * time.Second}); err != nil {
		t.Fatalf("synthesize: %v", err)
	}
	argv, _ := os.ReadFile(argLog)
	if strings.Contains(string(argv), "Sensitive") || strings.Contains(string(argv), "中文秘密") {
		t.Fatalf("text leaked into argv: %s", argv)
	}
	if !strings.Contains(string(argv), "--file ") || strings.Contains(string(argv), "--text") {
		t.Fatalf("expected --file transport, got: %s", argv)
	}
	got, err := os.ReadFile(textLog)
	if err != nil || string(got) != secretText {
		t.Fatalf("text file content mismatch: %q err=%v", got, err)
	}
}

func TestEdgeFallbackConsentFlag(t *testing.T) {
	bin := writeFakeBin(t, "edge-tts", "exit 0\n")
	ff := writeFakeBin(t, "ffmpeg", "exit 0\n")
	cfg := model.EdgeTTSConfig{Binary: bin, FFmpeg: ff, DefaultVoice: "en-US-JennyNeural", Enabled: true}
	eng := &EdgeEngine{Cfg: cfg}
	st := eng.Status(context.Background())
	if !st.Available || !strings.Contains(st.Detail, "仅显式请求") {
		t.Fatalf("unexpected status without fallback consent: %+v", st)
	}
	cfg.AllowFallback = true
	eng = &EdgeEngine{Cfg: cfg}
	st = eng.Status(context.Background())
	if !strings.Contains(st.Detail, "已显式授权") {
		t.Fatalf("unexpected status with fallback consent: %+v", st)
	}
}
