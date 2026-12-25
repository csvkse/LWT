package tts

import (
	"bytes"
	"context"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
)

var edgeVoiceRe = regexp.MustCompile(`^[A-Za-z]{2,3}-[A-Za-z]{2,4}-[A-Za-z0-9]{2,40}Neural$`)

// EdgeEngine wraps the unofficial edge-tts CLI (network) and converts the
// returned MP3 to PCM WAV with ffmpeg. It is disabled by default and only
// runs when both online synthesis and Edge TTS are explicitly enabled.
type EdgeEngine struct {
	Cfg     model.EdgeTTSConfig
	TmpDir  string
	Timeout time.Duration
	Tracker *ProcTracker
}

// Name implements Engine.
func (e *EdgeEngine) Name() string { return model.BackendEdgeTTS }

// Online implements Engine.
func (e *EdgeEngine) Online() bool { return true }

func (e *EdgeEngine) defaultVoice() string {
	if v := strings.TrimSpace(e.Cfg.DefaultVoice); v != "" {
		return v
	}
	return "en-US-JennyNeural"
}

// Voices implements Engine with common edge-tts neural voice ids.
func (e *EdgeEngine) Voices(_ context.Context) []model.Voice {
	base := []struct{ id, label, lang string }{
		{"en-US-JennyNeural", "Jenny（美式女声）", "en-US"},
		{"en-US-GuyNeural", "Guy（美式男声）", "en-US"},
		{"en-GB-SoniaNeural", "Sonia（英式女声）", "en-GB"},
		{"en-GB-RyanNeural", "Ryan（英式男声）", "en-GB"},
		{"zh-CN-XiaoxiaoNeural", "晓晓（中文女声）", "zh-CN"},
		{"zh-CN-YunxiNeural", "云希（中文男声）", "zh-CN"},
	}
	def := e.defaultVoice()
	out := make([]model.Voice, 0, len(base)+1)
	found := false
	for _, v := range base {
		label := v.label
		if v.id == def {
			label += "（默认）"
			found = true
		}
		out = append(out, model.Voice{ID: v.id, Label: label, Lang: v.lang, Source: model.BackendEdgeTTS})
	}
	if !found && def != "" {
		out = append([]model.Voice{{ID: def, Label: def + "（默认）", Source: model.BackendEdgeTTS}}, out...)
	}
	return out
}

// Status implements Engine.
func (e *EdgeEngine) Status(_ context.Context) model.BackendStatus {
	st := model.BackendStatus{Name: model.BackendEdgeTTS, Online: true, VoiceCount: len(e.Voices(context.Background()))}
	if e.Tracker != nil {
		n, mem := e.Tracker.Stats(model.BackendEdgeTTS)
		st.Running, st.MemoryBytes = n > 0, mem
	}
	if !e.Cfg.Enabled {
		st.Detail = "Edge TTS 默认关闭（非官方在线服务，需显式启用并允许在线合成）"
		return st
	}
	if _, err := resolveExecutable(e.Cfg.Binary, "edge-tts 可执行文件"); err != nil {
		st.Detail = err.Error()
		return st
	}
	if _, err := resolveExecutable(e.Cfg.FFmpeg, "ffmpeg 可执行文件"); err != nil {
		st.Detail = err.Error()
		return st
	}
	st.Configured = true
	st.Available = true
	if e.Cfg.AllowFallback {
		st.Detail = "Edge TTS（非官方在线服务，已显式授权参与自动降级）"
	} else {
		st.Detail = "Edge TTS（非官方在线服务，仅显式请求时使用）"
	}
	return st
}

func edgeRate(speed float64) string {
	if speed <= 0 {
		speed = 1
	}
	pct := int(math.Round((speed - 1) * 100))
	if pct > 100 {
		pct = 100
	}
	if pct < -50 {
		pct = -50
	}
	if pct >= 0 {
		return "+" + strconv.Itoa(pct) + "%"
	}
	return strconv.Itoa(pct) + "%"
}

// Synthesize implements Engine: edge-tts writes an MP3 into a private temp
// directory, then ffmpeg converts it to 24 kHz mono PCM WAV.
func (e *EdgeEngine) Synthesize(ctx context.Context, text string, opts Options) (Result, error) {
	if !e.Cfg.Enabled {
		return Result{}, &model.OnlineDisabledError{Message: "Edge TTS 默认关闭，需在配置中显式启用"}
	}
	edgeBin, err := resolveExecutable(e.Cfg.Binary, "edge-tts 可执行文件")
	if err != nil {
		return Result{}, err
	}
	ffmpegBin, err := resolveExecutable(e.Cfg.FFmpeg, "ffmpeg 可执行文件")
	if err != nil {
		return Result{}, err
	}
	voice := strings.TrimSpace(opts.Voice)
	if voice == "" {
		voice = e.defaultVoice()
	}
	if !edgeVoiceRe.MatchString(voice) {
		return Result{}, &model.ValidationError{Message: "Edge TTS 音色名称格式无效（示例 en-US-JennyNeural）"}
	}
	speed := opts.Speed
	if speed <= 0 {
		speed = 1
	}
	tmpRoot := e.TmpDir
	if tmpRoot == "" {
		tmpRoot = os.TempDir()
	}
	tmpDir, err := os.MkdirTemp(tmpRoot, "edge-")
	if err != nil {
		return Result{}, &model.BackendError{Message: "无法创建临时目录"}
	}
	defer os.RemoveAll(tmpDir)
	mp3Path := filepath.Join(tmpDir, "out.mp3")
	wavPath := filepath.Join(tmpDir, "out.wav")
	// Text is passed through a private 0600 file (never argv) so user content
	// cannot appear in process listings or shell history.
	textPath := filepath.Join(tmpDir, "input.txt")
	if err := os.WriteFile(textPath, []byte(text), 0o600); err != nil {
		return Result{}, &model.BackendError{Message: "无法写入 Edge TTS 临时文本"}
	}

	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = e.Timeout
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	env := []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + tmpDir, "TMPDIR=" + tmpDir, "LANG=C.UTF-8"}
	start := time.Now()

	edgeArgs := []string{"--voice", voice, "--rate=" + edgeRate(speed), "--file", textPath, "--write-media", mp3Path}
	edgeCmd := exec.CommandContext(runCtx, edgeBin, edgeArgs...)
	edgeCmd.Dir = tmpDir
	edgeCmd.Env = env
	var edgeErr bytes.Buffer
	edgeCmd.Stderr = &limitedWriter{w: &edgeErr, limit: 4096}
	if err := runTracked(runCtx, edgeCmd, e.Tracker, model.BackendEdgeTTS); err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return Result{}, &model.TimeoutError{Message: "Edge TTS 合成超时"}
		}
		summary := SanitizeSummary(edgeErr.String(), 200)
		if summary != "" {
			return Result{}, &model.BackendError{Message: "Edge TTS 合成失败: " + summary}
		}
		return Result{}, &model.BackendError{Message: "Edge TTS 合成失败"}
	}
	ffArgs := []string{"-hide_banner", "-loglevel", "error", "-y", "-i", mp3Path, "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav", wavPath}
	ffCmd := exec.CommandContext(runCtx, ffmpegBin, ffArgs...)
	ffCmd.Dir = tmpDir
	ffCmd.Env = env
	var ffErr bytes.Buffer
	ffCmd.Stderr = &limitedWriter{w: &ffErr, limit: 4096}
	if err := runTracked(runCtx, ffCmd, e.Tracker, model.BackendEdgeTTS); err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return Result{}, &model.TimeoutError{Message: "Edge TTS 音频转换超时"}
		}
		summary := SanitizeSummary(ffErr.String(), 200)
		if summary != "" {
			return Result{}, &model.BackendError{Message: "ffmpeg 转换失败: " + summary}
		}
		return Result{}, &model.BackendError{Message: "ffmpeg 转换失败"}
	}
	data, err := os.ReadFile(wavPath)
	if err != nil {
		return Result{}, &model.BackendError{Message: "ffmpeg 未生成音频文件"}
	}
	if len(data) > MaxAudioBytes {
		return Result{}, &model.InvalidAudioError{Message: "音频超过大小上限"}
	}
	return Result{
		Audio:       data,
		ContentType: "audio/wav",
		Format:      "wav",
		DurationMs:  time.Since(start).Milliseconds(),
		Voice:       voice,
		Backend:     model.BackendEdgeTTS,
	}, nil
}
