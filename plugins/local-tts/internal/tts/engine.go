// Package tts implements the pluggable speech backends of local-tts:
//   - piper: local Piper CLI (default, fully offline)
//   - kokoro: native local Kokoro ONNX via on-demand python subprocess
//   - local-openai: loopback OpenAI-compatible /audio/speech (e.g. Kokoro-FastAPI)
//   - edge-tts: unofficial edge-tts CLI + ffmpeg (opt-in online, disabled by default)
//   - openai-compatible: remote OpenAI-compatible /audio/speech (opt-in, https)
//   - azure: Azure Speech REST TTS with SSML (opt-in, https)
//
// Every backend returns validated PCM WAV bytes. Credentials are only ever
// passed in memory; error summaries are sanitised to never echo them.
package tts

import (
	"context"
	"fmt"
	"io"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
)

// MaxAudioBytes caps one synthesized audio response (5 MiB).
const MaxAudioBytes = 5 << 20

// Options carries per-request synthesis parameters.
type Options struct {
	Voice         string
	Speed         float64
	Timeout       time.Duration
	MaxDuration   time.Duration
	AllowLoopback bool // tests only: permit loopback for online backends
}

// Result is one synthesized audio clip.
type Result struct {
	Audio       []byte
	ContentType string
	Format      string
	DurationMs  int64
	Voice       string
	Backend     string
}

// Engine is one synthesis backend.
type Engine interface {
	Name() string
	Online() bool
	Synthesize(ctx context.Context, text string, opts Options) (Result, error)
	Voices(ctx context.Context) []model.Voice
	Status(ctx context.Context) model.BackendStatus
}

// SanitizeSummary trims and scrubs control characters and any secret literals.
func SanitizeSummary(s string, max int, secrets ...string) string {
	for _, sec := range secrets {
		if sec != "" {
			s = strings.ReplaceAll(s, sec, "[REDACTED]")
		}
	}
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if max > 0 && len(s) > max {
		s = s[:max]
	}
	return s
}

// readLimited reads at most limit bytes and fails if the source exceeds it.
func readLimited(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("response exceeds %d bytes", limit)
	}
	return data, nil
}
