package tts

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
)

var kokoroVoiceRe = regexp.MustCompile(`^[a-z]{2}_[a-z0-9_]{1,40}$`)

// kokoroScript is a self-contained stdlib-only WAV writer driven by the
// kokoro-onnx Python package. Text arrives on stdin; paths arrive as argv.
const kokoroScript = `import sys, wave, struct
from kokoro_onnx import Kokoro
model_path, voices_path, out_path, voice, speed, lang = sys.argv[1:7]
text = sys.stdin.read()
k = Kokoro(model_path, voices_path)
samples, sr = k.create(text, voice=voice, speed=float(speed), lang=lang or None)
pcm = b''.join(struct.pack('<h', max(-32768, min(32767, int(round(float(s) * 32767))))) for s in samples)
with wave.open(out_path, 'wb') as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(int(sr))
    w.writeframes(pcm)
`

// KokoroEngine runs the local Kokoro ONNX model through an on-demand private
// Python subprocess (kokoro-onnx). The process exits after each clip so model
// memory is released automatically.
type KokoroEngine struct {
	Cfg     model.KokoroConfig
	TmpDir  string
	Timeout time.Duration
	Tracker *ProcTracker
}

// Name implements Engine.
func (e *KokoroEngine) Name() string { return model.BackendKokoro }

// Online implements Engine.
func (e *KokoroEngine) Online() bool { return false }

func (e *KokoroEngine) resolvePython() (string, error) {
	return resolveExecutable(e.Cfg.Python, "Kokoro Python 解释器")
}

// resolveFile resolves a configured model file inside the model directory.
func (e *KokoroEngine) resolveFile(name, label string) (string, error) {
	dir := strings.TrimSpace(e.Cfg.ModelDir)
	if dir == "" || !filepath.IsAbs(dir) {
		return "", &model.NotConfiguredError{Message: "未配置 Kokoro 模型目录"}
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return "", &model.NotConfiguredError{Message: "未配置 Kokoro " + label}
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return "", &model.NotConfiguredError{Message: "Kokoro 模型目录无效"}
	}
	p := name
	if !filepath.IsAbs(p) {
		p = filepath.Join(absDir, p)
	}
	abs, err := filepath.Abs(p)
	if err != nil || !strings.HasPrefix(abs, absDir+string(filepath.Separator)) {
		return "", &model.ValidationError{Message: "Kokoro " + label + "路径非法"}
	}
	st, err := os.Stat(abs)
	if err != nil || st.IsDir() {
		return "", &model.NotConfiguredError{Message: "Kokoro " + label + "文件不存在"}
	}
	return abs, nil
}

func (e *KokoroEngine) defaultVoice() string {
	if v := strings.TrimSpace(e.Cfg.DefaultVoice); v != "" {
		return v
	}
	return "af_heart"
}

// KokoroVoiceCatalog lists well-known Kokoro v1.0 voice ids.
func KokoroVoiceCatalog() []model.Voice {
	base := []struct{ id, label, lang string }{
		{"af_heart", "af_heart（美式女声）", "en-US"},
		{"af_bella", "af_bella（美式女声）", "en-US"},
		{"am_michael", "am_michael（美式男声）", "en-US"},
		{"bf_emma", "bf_emma（英式女声）", "en-GB"},
		{"bm_george", "bm_george（英式男声）", "en-GB"},
		{"zf_xiaobei", "zf_xiaobei（中文女声）", "zh-CN"},
		{"zm_yunjian", "zm_yunjian（中文男声）", "zh-CN"},
	}
	out := make([]model.Voice, 0, len(base))
	for _, v := range base {
		out = append(out, model.Voice{ID: v.id, Label: v.label, Lang: v.lang, Source: model.BackendKokoro})
	}
	return out
}

// Voices implements Engine.
func (e *KokoroEngine) Voices(_ context.Context) []model.Voice {
	def := e.defaultVoice()
	out := KokoroVoiceCatalog()
	found := false
	for i := range out {
		if out[i].ID == def {
			out[i].Label += "（默认）"
			found = true
		}
	}
	if !found && def != "" {
		out = append([]model.Voice{{ID: def, Label: def + "（默认）", Source: model.BackendKokoro}}, out...)
	}
	return out
}

// Status implements Engine.
func (e *KokoroEngine) Status(_ context.Context) model.BackendStatus {
	st := model.BackendStatus{Name: model.BackendKokoro, VoiceCount: len(e.Voices(context.Background()))}
	if e.Tracker != nil {
		n, mem := e.Tracker.Stats(model.BackendKokoro)
		st.Running, st.MemoryBytes = n > 0, mem
	}
	if _, err := e.resolvePython(); err != nil {
		st.Detail = err.Error()
		return st
	}
	if _, err := e.resolveFile(e.Cfg.ModelFile, "模型"); err != nil {
		st.Detail = err.Error()
		return st
	}
	if _, err := e.resolveFile(e.Cfg.VoicesFile, "音色"); err != nil {
		st.Detail = err.Error()
		return st
	}
	st.Configured = true
	st.Available = true
	st.Detail = "Kokoro ONNX 本地合成就绪（按需子进程，退出即释放内存）"
	return st
}

func kokoroLang(voice string) string {
	switch voice[:2] {
	case "af", "am":
		return "en-US"
	case "bf", "bm":
		return "en-GB"
	case "zf", "zm":
		return "zh-CN"
	}
	return "en-US"
}

// Synthesize implements Engine by invoking python -I with the embedded
// kokoro-onnx script, then reading and deleting the temp WAV.
func (e *KokoroEngine) Synthesize(ctx context.Context, text string, opts Options) (Result, error) {
	py, err := e.resolvePython()
	if err != nil {
		return Result{}, err
	}
	modelPath, err := e.resolveFile(e.Cfg.ModelFile, "模型")
	if err != nil {
		return Result{}, err
	}
	voicesPath, err := e.resolveFile(e.Cfg.VoicesFile, "音色")
	if err != nil {
		return Result{}, err
	}
	voice := strings.TrimSpace(opts.Voice)
	if voice == "" {
		voice = e.defaultVoice()
	}
	if !kokoroVoiceRe.MatchString(voice) {
		return Result{}, &model.ValidationError{Message: "Kokoro 音色名称不合法"}
	}
	speed := opts.Speed
	if speed <= 0 {
		speed = 1
	}
	tmpRoot := e.TmpDir
	if tmpRoot == "" {
		tmpRoot = os.TempDir()
	}
	tmpDir, err := os.MkdirTemp(tmpRoot, "kokoro-")
	if err != nil {
		return Result{}, &model.BackendError{Message: "无法创建临时目录"}
	}
	defer os.RemoveAll(tmpDir)
	outPath := filepath.Join(tmpDir, "out.wav")

	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = e.Timeout
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	args := []string{"-I", "-c", kokoroScript, modelPath, voicesPath, outPath, voice, strconv.FormatFloat(speed, 'f', 3, 64), kokoroLang(voice)}
	cmd := exec.CommandContext(runCtx, py, args...)
	cmd.Dir = tmpDir
	cmd.Stdin = strings.NewReader(text)
	var stderr bytes.Buffer
	cmd.Stderr = &limitedWriter{w: &stderr, limit: 4096}
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=" + tmpDir,
		"TMPDIR=" + tmpDir,
		"LANG=C.UTF-8",
		"PYTHONNOUSERSITE=1",
		"PYTHONDONTWRITEBYTECODE=1",
	}
	start := time.Now()
	if err := runTracked(runCtx, cmd, e.Tracker, model.BackendKokoro); err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return Result{}, &model.TimeoutError{Message: "本地 Kokoro 合成超时"}
		}
		summary := SanitizeSummary(stderr.String(), 200)
		if summary != "" {
			return Result{}, &model.BackendError{Message: "Kokoro 合成失败: " + summary}
		}
		return Result{}, &model.BackendError{Message: "Kokoro 合成失败"}
	}
	data, err := os.ReadFile(outPath)
	if err != nil {
		return Result{}, &model.BackendError{Message: "Kokoro 未生成音频文件"}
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
		Backend:     model.BackendKokoro,
	}, nil
}

// resolveExecutable resolves a bare command name via PATH or validates an
// absolute executable path. Used by local CLI backends.
func resolveExecutable(raw, label string) (string, error) {
	bin := strings.TrimSpace(raw)
	if bin == "" {
		return "", &model.NotConfiguredError{Message: "未配置 " + label + " 路径"}
	}
	if !strings.ContainsAny(bin, `/\`) {
		p, err := exec.LookPath(bin)
		if err != nil {
			return "", &model.NotConfiguredError{Message: "未找到 " + label + "（请检查安装与 PATH）"}
		}
		return p, nil
	}
	if !filepath.IsAbs(bin) {
		return "", &model.ValidationError{Message: label + "路径必须是绝对路径或命令名"}
	}
	st, err := os.Stat(bin)
	if err != nil || st.IsDir() {
		return "", &model.NotConfiguredError{Message: label + "不存在"}
	}
	if st.Mode()&0o111 == 0 {
		return "", &model.NotConfiguredError{Message: label + "不可执行"}
	}
	return bin, nil
}

// runTracked runs cmd with the tracker recording its PID, and makes sure the
// process group is killed on context cancellation or timeout.
func runTracked(ctx context.Context, cmd *exec.Cmd, tracker *ProcTracker, engine string) error {
	cmd.SysProcAttr = sysProcAttr()
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			_ = killProcessTree(cmd.Process.Pid)
		}
		return nil
	}
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Start(); err != nil {
		return err
	}
	if cmd.Process != nil && tracker != nil {
		tracker.Register(engine, cmd.Process.Pid)
		defer tracker.Unregister(engine, cmd.Process.Pid)
	}
	return cmd.Wait()
}

var _ = fmt.Sprintf
