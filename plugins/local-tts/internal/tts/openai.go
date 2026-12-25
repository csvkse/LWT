package tts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/ssrf"
)

// OpenAIConfig configures one OpenAI-compatible /audio/speech backend.
type OpenAIConfig struct {
	Local        bool // loopback-only service (local-openai)
	BaseURL      string
	Model        string
	DefaultVoice string
	APIKey       string
	AllowLoop    bool // tests only
}

// OpenAIEngine implements the OpenAI-compatible /audio/speech protocol. The
// same protocol serves the co-located local service and remote providers.
type OpenAIEngine struct {
	Cfg     OpenAIConfig
	Timeout time.Duration
}

// Name implements Engine.
func (e *OpenAIEngine) Name() string {
	if e.Cfg.Local {
		return model.BackendLocalOpen
	}
	return model.BackendOpenAI
}

// Online implements Engine.
func (e *OpenAIEngine) Online() bool { return !e.Cfg.Local }

func (e *OpenAIEngine) baseURL() (string, error) {
	if e.Cfg.Local {
		u, err := ssrf.ValidateLocalURL(e.Cfg.BaseURL)
		if err != nil {
			return "", &model.ValidationError{Message: "本机 OpenAI 兼容服务地址无效：" + err.Error()}
		}
		return u.String(), nil
	}
	u, err := ssrf.ValidateOnlineURL(e.Cfg.BaseURL, e.Cfg.AllowLoop)
	if err != nil {
		return "", &model.ValidationError{Message: "在线 OpenAI 兼容地址无效：" + err.Error()}
	}
	return u.String(), nil
}

func (e *OpenAIEngine) defaultVoice() string {
	if v := strings.TrimSpace(e.Cfg.DefaultVoice); v != "" {
		return v
	}
	if e.Cfg.Local {
		return "af_heart"
	}
	return "alloy"
}

func (e *OpenAIEngine) modelName() string {
	if m := strings.TrimSpace(e.Cfg.Model); m != "" {
		return m
	}
	if e.Cfg.Local {
		return "kokoro"
	}
	return "tts-1"
}

// Voices implements Engine. Remote OpenAI-compatible services do not expose a
// discovery endpoint here, so a curated suggestion list plus the configured
// default is returned; local services list a small Kokoro-compatible set.
func (e *OpenAIEngine) Voices(_ context.Context) []model.Voice {
	def := e.defaultVoice()
	var list []model.Voice
	if e.Cfg.Local {
		for _, v := range []struct{ id, label, lang string }{
			{"af_heart", "Kokoro af_heart（美式女声）", "en-US"},
			{"af_bella", "Kokoro af_bella（美式女声）", "en-US"},
			{"am_michael", "Kokoro am_michael（美式男声）", "en-US"},
			{"bf_emma", "Kokoro bf_emma（英式女声）", "en-GB"},
			{"bm_george", "Kokoro bm_george（英式男声）", "en-GB"},
			{"zf_xiaobei", "Kokoro zf_xiaobei（中文女声）", "zh-CN"},
			{"zm_yunjian", "Kokoro zm_yunjian（中文男声）", "zh-CN"},
		} {
			list = append(list, model.Voice{ID: v.id, Label: v.label, Lang: v.lang, Source: e.Name()})
		}
	} else {
		for _, v := range []struct{ id, label, lang string }{
			{"alloy", "alloy", "en-US"},
			{"echo", "echo", "en-US"},
			{"fable", "fable", "en-US"},
			{"onyx", "onyx", "en-US"},
			{"nova", "nova", "en-US"},
			{"shimmer", "shimmer", "en-US"},
		} {
			list = append(list, model.Voice{ID: v.id, Label: v.label, Lang: v.lang, Source: e.Name()})
		}
	}
	found := false
	for i := range list {
		if list[i].ID == def {
			list[i].Label += "（默认）"
			found = true
		}
	}
	if !found && def != "" {
		list = append([]model.Voice{{ID: def, Label: def + "（默认）", Source: e.Name()}}, list...)
	}
	return list
}

// Status implements Engine.
func (e *OpenAIEngine) Status(_ context.Context) model.BackendStatus {
	st := model.BackendStatus{Name: e.Name(), Online: e.Online()}
	if _, err := e.baseURL(); err != nil {
		st.Detail = err.Error()
		return st
	}
	st.VoiceCount = len(e.Voices(context.Background()))
	if e.Online() && strings.TrimSpace(e.Cfg.APIKey) == "" {
		st.Detail = "已填写地址但尚未保存 API Key"
		return st
	}
	st.Configured = true
	st.Available = true
	if e.Cfg.Local {
		st.Detail = "本机 OpenAI 兼容语音服务（需确保该服务已启动）"
	} else {
		st.Detail = "在线 OpenAI 兼容语音服务（仅显式开启在线合成时使用）"
	}
	return st
}

type openAISpeechRequest struct {
	Model          string  `json:"model"`
	Input          string  `json:"input"`
	Voice          string  `json:"voice"`
	Speed          float64 `json:"speed"`
	ResponseFormat string  `json:"response_format"`
}

// Synthesize implements Engine.
func (e *OpenAIEngine) Synthesize(ctx context.Context, text string, opts Options) (Result, error) {
	base, err := e.baseURL()
	if err != nil {
		return Result{}, err
	}
	key := strings.TrimSpace(e.Cfg.APIKey)
	if e.Online() && key == "" {
		return Result{}, &model.NotConfiguredError{Message: "尚未保存在线 OpenAI 兼容服务的 API Key"}
	}
	voice := strings.TrimSpace(opts.Voice)
	if voice == "" {
		voice = e.defaultVoice()
	}
	if len(voice) > 64 {
		return Result{}, &model.ValidationError{Message: "音色名称过长"}
	}
	speed := opts.Speed
	if speed <= 0 {
		speed = 1
	}
	body, err := json.Marshal(openAISpeechRequest{
		Model:          e.modelName(),
		Input:          text,
		Voice:          voice,
		Speed:          speed,
		ResponseFormat: "wav",
	})
	if err != nil {
		return Result{}, &model.BackendError{Message: "无法构造语音请求"}
	}

	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = e.Timeout
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	policy := ssrf.Policy{LoopbackOnly: e.Cfg.Local, AllowLoopback: e.Cfg.AllowLoop && !e.Cfg.Local}
	client := ssrf.NewHTTPClient(policy, timeout)

	endpoint := strings.TrimRight(base, "/") + "/audio/speech"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return Result{}, &model.BackendError{Message: "无法创建语音请求"}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "audio/wav, audio/x-wav, application/octet-stream")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}

	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, ssrf.ErrBlockedDestination) {
			return Result{}, &model.ValidationError{Message: "目标地址被 SSRF 策略拦截"}
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) || isTimeout(err) {
			return Result{}, &model.TimeoutError{Message: "语音服务请求超时"}
		}
		return Result{}, &model.BackendError{Message: "无法连接语音服务"}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := readLimited(resp.Body, 512)
		return Result{}, &model.UpstreamError{
			StatusCode: resp.StatusCode,
			Summary:    "语音服务返回 HTTP " + http.StatusText(resp.StatusCode) + sanitizeDetail(msg, key),
		}
	}
	ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if i := strings.Index(ct, ";"); i >= 0 {
		ct = strings.TrimSpace(ct[:i])
	}
	data, err := readLimited(resp.Body, MaxAudioBytes)
	if err != nil {
		return Result{}, &model.InvalidAudioError{Message: "音频响应过大或读取失败"}
	}
	return Result{
		Audio:       data,
		ContentType: "audio/wav",
		Format:      "wav",
		DurationMs:  time.Since(start).Milliseconds(),
		Voice:       voice,
		Backend:     e.Name(),
	}, nil
}

func sanitizeDetail(raw []byte, key string) string {
	if len(raw) == 0 {
		return ""
	}
	detail := SanitizeSummary(string(raw), 160, key)
	if detail == "" {
		return ""
	}
	return ": " + detail
}

func isTimeout(err error) bool {
	var ne interface{ Timeout() bool }
	return errors.As(err, &ne) && ne.Timeout()
}

var _ io.Reader
