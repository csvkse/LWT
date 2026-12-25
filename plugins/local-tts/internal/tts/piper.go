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
	"sort"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
)

var voiceIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// PiperEngine runs the local Piper CLI (fully offline).
type PiperEngine struct {
	Cfg     model.PiperConfig
	TmpDir  string
	Timeout time.Duration
	Tracker *ProcTracker
	// Enabled restricts selectable models to installed+enabled ids when non-nil.
	Enabled []string
}

// Name implements Engine.
func (e *PiperEngine) Name() string { return model.BackendPiper }

// Online implements Engine.
func (e *PiperEngine) Online() bool { return false }

// resolveBinary returns the executable path to run. Bare names are resolved
// through PATH; paths must be absolute and executable.
func (e *PiperEngine) resolveBinary() (string, error) {
	bin := strings.TrimSpace(e.Cfg.Binary)
	if bin == "" {
		return "", &model.NotConfiguredError{Message: "未配置 Piper 可执行文件路径"}
	}
	if !strings.ContainsAny(bin, `/\`) {
		p, err := exec.LookPath(bin)
		if err != nil {
			return "", &model.NotConfiguredError{Message: "未找到 Piper 可执行文件（请检查安装与 PATH）"}
		}
		return p, nil
	}
	if !filepath.IsAbs(bin) {
		return "", &model.ValidationError{Message: "Piper 可执行文件路径必须是绝对路径或命令名"}
	}
	st, err := os.Stat(bin)
	if err != nil || st.IsDir() {
		return "", &model.NotConfiguredError{Message: "Piper 可执行文件不存在"}
	}
	if st.Mode()&0o111 == 0 {
		return "", &model.NotConfiguredError{Message: "Piper 可执行文件不可执行"}
	}
	return bin, nil
}

// voiceModels lists *.onnx files inside the configured model directory.
func (e *PiperEngine) voiceModels() []string {
	dir := strings.TrimSpace(e.Cfg.ModelDir)
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var names []string
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if strings.HasSuffix(strings.ToLower(name), ".onnx") {
			base := strings.TrimSuffix(name, ".onnx")
			if voiceIDRe.MatchString(base) {
				names = append(names, base)
			}
		}
	}
	if e.Enabled != nil {
		allowed := map[string]bool{}
		for _, id := range e.Enabled {
			allowed[id] = true
		}
		filtered := names[:0]
		for _, n := range names {
			if allowed[n] {
				filtered = append(filtered, n)
			}
		}
		names = filtered
	}
	sort.Strings(names)
	return names
}

// resolveVoice picks the requested voice, else the configured default, else
// the first installed model.
func (e *PiperEngine) resolveVoice(requested string) (string, string, error) {
	requested = strings.TrimSpace(requested)
	installed := e.voiceModels()
	has := func(v string) bool {
		for _, x := range installed {
			if x == v {
				return true
			}
		}
		return false
	}
	candidate := requested
	if candidate == "" {
		candidate = strings.TrimSpace(e.Cfg.DefaultVoice)
	}
	if candidate == "" && len(installed) > 0 {
		candidate = installed[0]
	}
	if candidate == "" {
		return "", "", &model.NotConfiguredError{Message: "未安装任何 Piper 语音模型（请将 .onnx 模型放入模型目录）"}
	}
	if !voiceIDRe.MatchString(candidate) {
		return "", "", &model.ValidationError{Message: "音色名称不合法"}
	}
	if !has(candidate) {
		return "", "", &model.ValidationError{Message: "未找到音色模型：" + candidate}
	}
	modelPath := filepath.Join(e.Cfg.ModelDir, candidate+".onnx")
	absDir, err := filepath.Abs(e.Cfg.ModelDir)
	if err != nil {
		return "", "", &model.NotConfiguredError{Message: "模型目录无效"}
	}
	absModel, err := filepath.Abs(modelPath)
	if err != nil || !strings.HasPrefix(absModel, absDir+string(filepath.Separator)) {
		return "", "", &model.ValidationError{Message: "音色模型路径非法"}
	}
	return candidate, absModel, nil
}

func piperLang(voice string) string {
	parts := strings.FieldsFunc(voice, func(r rune) bool { return r == '_' || r == '-' })
	if len(parts) >= 2 {
		return strings.ToLower(parts[0]) + "-" + strings.ToUpper(parts[1])
	}
	return ""
}

// Voices implements Engine.
func (e *PiperEngine) Voices(_ context.Context) []model.Voice {
	names := e.voiceModels()
	out := make([]model.Voice, 0, len(names))
	for _, n := range names {
		out = append(out, model.Voice{ID: n, Label: n, Lang: piperLang(n), Source: model.BackendPiper})
	}
	return out
}

// Status implements Engine.
func (e *PiperEngine) Status(_ context.Context) model.BackendStatus {
	st := model.BackendStatus{Name: model.BackendPiper}
	bin, err := e.resolveBinary()
	if err != nil {
		st.Detail = err.Error()
		st.VoiceCount = len(e.voiceModels())
		return st
	}
	voices := e.voiceModels()
	st.VoiceCount = len(voices)
	st.Configured = true
	if len(voices) == 0 {
		st.Detail = "已找到 Piper 可执行文件，但模型目录为空（需放入 .onnx 模型）"
		return st
	}
	st.Available = true
	st.Detail = "Piper 本地合成就绪（" + filepath.Base(bin) + "，" + strconv.Itoa(len(voices)) + " 个模型）"
	return st
}

// Synthesize implements Engine by invoking the Piper CLI with text on stdin
// and writing a WAV file into a private temp directory.
func (e *PiperEngine) Synthesize(ctx context.Context, text string, opts Options) (Result, error) {
	bin, err := e.resolveBinary()
	if err != nil {
		return Result{}, err
	}
	voice, modelPath, err := e.resolveVoice(opts.Voice)
	if err != nil {
		return Result{}, err
	}
	tmpRoot := e.TmpDir
	if tmpRoot == "" {
		tmpRoot = os.TempDir()
	}
	tmpDir, err := os.MkdirTemp(tmpRoot, "piper-")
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

	speed := opts.Speed
	if speed <= 0 {
		speed = 1
	}
	lengthScale := 1.0 / speed
	args := []string{"--model", modelPath, "--output_file", outPath}
	if st, err := os.Stat(modelPath + ".json"); err == nil && !st.IsDir() {
		args = append(args, "--config", modelPath+".json")
	}
	if opts.Speed > 0 {
		args = append(args, "--length_scale", strconv.FormatFloat(lengthScale, 'f', 4, 64))
	}
	if e.Cfg.SpeakerID >= 0 {
		args = append(args, "--speaker", strconv.Itoa(e.Cfg.SpeakerID))
	}

	cmd := exec.CommandContext(runCtx, bin, args...)
	cmd.Dir = tmpDir
	cmd.Stdin = strings.NewReader(text + "\n")
	var stderr bytes.Buffer
	cmd.Stderr = &limitedWriter{w: &stderr, limit: 4096}
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + tmpDir, "TMPDIR=" + tmpDir, "LANG=C.UTF-8"}

	cmd.SysProcAttr = sysProcAttr()
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			return killProcessTree(cmd.Process.Pid)
		}
		return nil
	}
	cmd.WaitDelay = 2 * time.Second
	start := time.Now()
	if err := runTracked(runCtx, cmd, e.Tracker, model.BackendPiper); err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return Result{}, &model.TimeoutError{Message: "本地 Piper 合成超时"}
		}
		summary := SanitizeSummary(stderr.String(), 200)
		if summary != "" {
			return Result{}, &model.BackendError{Message: "Piper 合成失败: " + summary}
		}
		return Result{}, &model.BackendError{Message: "Piper 合成失败"}
	}
	data, err := os.ReadFile(outPath)
	if err != nil {
		return Result{}, &model.BackendError{Message: "Piper 未生成音频文件"}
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
		Backend:     model.BackendPiper,
	}, nil
}

type limitedWriter struct {
	w     *bytes.Buffer
	limit int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.w.Len() < l.limit {
		remain := l.limit - l.w.Len()
		if len(p) > remain {
			_, _ = l.w.Write(p[:remain])
		} else {
			_, _ = l.w.Write(p)
		}
	}
	return len(p), nil
}

// ensure fmt is used for error wrapping helpers.
var _ = fmt.Sprintf
