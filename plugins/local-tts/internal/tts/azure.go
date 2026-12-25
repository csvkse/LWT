package tts

import (
	"bytes"
	"context"
	"errors"
	"html"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/ssrf"
)

var (
	azureRegionRe = regexp.MustCompile(`^[a-z0-9]{2,32}$`)
	azureVoiceRe  = regexp.MustCompile(`^[A-Za-z]{2,3}-[A-Za-z]{2,4}-[A-Za-z0-9]{2,32}(Neural|MultilingualNeural)?$`)
)

// AzureEngine implements the Azure Speech REST TTS protocol (SSML over
// https://<region>.tts.speech.microsoft.com/cognitiveservices/v1).
type AzureEngine struct {
	Region       string
	Endpoint     string // optional full endpoint override (https, public)
	DefaultVoice string
	APIKey       string
	AllowLoop    bool // tests only
	Timeout      time.Duration
}

// Name implements Engine.
func (e *AzureEngine) Name() string { return model.BackendAzure }

// Online implements Engine.
func (e *AzureEngine) Online() bool { return true }

func (e *AzureEngine) endpoint() (string, error) {
	if ep := strings.TrimSpace(e.Endpoint); ep != "" {
		u, err := ssrf.ValidateOnlineURL(ep, e.AllowLoop)
		if err != nil {
			return "", &model.ValidationError{Message: "Azure 端点地址无效：" + err.Error()}
		}
		return u.String(), nil
	}
	region := strings.ToLower(strings.TrimSpace(e.Region))
	if region == "" {
		return "", &model.NotConfiguredError{Message: "尚未配置 Azure 区域（region）"}
	}
	if !azureRegionRe.MatchString(region) {
		return "", &model.ValidationError{Message: "Azure 区域格式无效"}
	}
	return "https://" + region + ".tts.speech.microsoft.com/cognitiveservices/v1", nil
}

func (e *AzureEngine) defaultVoice() string {
	if v := strings.TrimSpace(e.DefaultVoice); v != "" {
		return v
	}
	return "en-US-JennyNeural"
}

// Voices implements Engine with common Azure neural voices.
func (e *AzureEngine) Voices(_ context.Context) []model.Voice {
	def := e.defaultVoice()
	base := []struct{ id, label, lang string }{
		{"en-US-JennyNeural", "Jenny（美式女声）", "en-US"},
		{"en-US-GuyNeural", "Guy（美式男声）", "en-US"},
		{"en-GB-SoniaNeural", "Sonia（英式女声）", "en-GB"},
		{"en-GB-RyanNeural", "Ryan（英式男声）", "en-GB"},
		{"zh-CN-XiaoxiaoNeural", "晓晓（中文女声）", "zh-CN"},
		{"zh-CN-YunxiNeural", "云希（中文男声）", "zh-CN"},
	}
	out := make([]model.Voice, 0, len(base)+1)
	found := false
	for _, v := range base {
		label := v.label
		if v.id == def {
			label += "（默认）"
			found = true
		}
		out = append(out, model.Voice{ID: v.id, Label: label, Lang: v.lang, Source: model.BackendAzure})
	}
	if !found && def != "" {
		out = append([]model.Voice{{ID: def, Label: def + "（默认）", Source: model.BackendAzure}}, out...)
	}
	return out
}

// Status implements Engine.
func (e *AzureEngine) Status(_ context.Context) model.BackendStatus {
	st := model.BackendStatus{Name: model.BackendAzure, Online: true, VoiceCount: len(e.Voices(context.Background()))}
	if _, err := e.endpoint(); err != nil {
		st.Detail = err.Error()
		return st
	}
	if strings.TrimSpace(e.APIKey) == "" {
		st.Detail = "已配置区域但尚未保存 Azure 语音 Key"
		return st
	}
	st.Configured = true
	st.Available = true
	st.Detail = "Azure Speech REST（仅显式开启在线合成时使用）"
	return st
}

func azureRate(speed float64) string {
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

// Synthesize implements Engine using SSML.
func (e *AzureEngine) Synthesize(ctx context.Context, text string, opts Options) (Result, error) {
	endpoint, err := e.endpoint()
	if err != nil {
		return Result{}, err
	}
	key := strings.TrimSpace(e.APIKey)
	if key == "" {
		return Result{}, &model.NotConfiguredError{Message: "尚未保存 Azure 语音 Key"}
	}
	voice := strings.TrimSpace(opts.Voice)
	if voice == "" {
		voice = e.defaultVoice()
	}
	if !azureVoiceRe.MatchString(voice) {
		return Result{}, &model.ValidationError{Message: "Azure 音色名称格式无效（示例 en-US-JennyNeural）"}
	}
	lang := strings.Join(strings.SplitN(voice, "-", 3)[:2], "-")
	escaped := html.EscapeString(text)
	ssml := `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='` + lang + `'>` +
		`<voice name='` + voice + `'><prosody rate='` + azureRate(opts.Speed) + `'>` + escaped + `</prosody></voice></speak>`

	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = e.Timeout
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	client := ssrf.NewHTTPClient(ssrf.Policy{AllowLoopback: e.AllowLoop}, timeout)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewBufferString(ssml))
	if err != nil {
		return Result{}, &model.BackendError{Message: "无法创建 Azure 语音请求"}
	}
	req.Header.Set("Content-Type", "application/ssml+xml")
	req.Header.Set("X-Microsoft-OutputFormat", "riff-24khz-16bit-mono-pcm")
	req.Header.Set("Ocp-Apim-Subscription-Key", key)
	req.Header.Set("User-Agent", "lwt-local-tts/"+model.Version)
	req.Header.Set("Accept", "audio/wav, audio/x-wav")

	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, ssrf.ErrBlockedDestination) {
			return Result{}, &model.ValidationError{Message: "目标地址被 SSRF 策略拦截"}
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) || isTimeout(err) {
			return Result{}, &model.TimeoutError{Message: "Azure 语音请求超时"}
		}
		return Result{}, &model.BackendError{Message: "无法连接 Azure 语音服务"}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := readLimited(resp.Body, 512)
		return Result{}, &model.UpstreamError{
			StatusCode: resp.StatusCode,
			Summary:    "Azure 语音服务返回 HTTP " + http.StatusText(resp.StatusCode) + sanitizeDetail(msg, key),
		}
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
		Backend:     model.BackendAzure,
	}, nil
}
