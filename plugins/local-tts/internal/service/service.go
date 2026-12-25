// Package service orchestrates local-tts: settings, credentials, backend
// selection, limits, caching and synthesis.
package service

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"linuxwebtool.local/local-tts/internal/audio"
	"linuxwebtool.local/local-tts/internal/cache"
	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/ssrf"
	"linuxwebtool.local/local-tts/internal/store"
	"linuxwebtool.local/local-tts/internal/tts"
)

// Limits for persisted settings.
const (
	MinMaxChars       = 1
	MaxMaxChars       = 4000
	MinTimeoutSec     = 3
	MaxTimeoutSec     = 60
	MinConcurrency    = 1
	MaxConcurrency    = 4
	MinCacheMB        = 1
	MaxCacheMB        = 1024
	MinMaxDurationSec = 5
	MaxMaxDurationSec = 300
	MinSpeed          = 0.5
	MaxSpeed          = 2.0
)

// SampleTexts used by the preview endpoint.
const (
	SampleEnglish = "Hello! This is a voice preview from the local text to speech service. The quick brown fox jumps over the lazy dog."
	SampleChinese = "你好！这是本地语音合成服务的音色试听。今天天气很好，适合学习和工作。"
)

// Options customises Service construction (tests only).
type Options struct {
	// AllowLoopback relaxes online endpoint validation to loopback (tests only).
	AllowLoopback bool
	// Now overrides the clock (tests only).
	Now func() time.Time
	// EngineFactory overrides backend construction (tests only).
	EngineFactory func(s *Service, backend string) (tts.Engine, error)
}

// LogEntry is one sanitised log line exposed by /api/logs.
type LogEntry struct {
	Time    string `json:"time"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

// Service owns all plugin state.
type Service struct {
	st    *store.Store
	cache *cache.Cache
	opts  Options

	mu       sync.Mutex
	settings model.Settings
	secrets  model.Secrets

	semMu sync.Mutex
	sem   chan struct{}

	inflight atomic.Int64

	logMu sync.Mutex
	logs  []LogEntry

	tracker         *tts.ProcTracker
	modelMu         sync.Mutex
	modelState      model.ModelState
	modelDownloadMu sync.Mutex
	progressMu      sync.Mutex
	progress        model.DownloadProgress
}

var safeCommandRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// validCommandName accepts only bare command names resolved through PATH.
// Arbitrary absolute executable paths are rejected so the console/settings
// API can never be used to launch arbitrary programs.
func validCommandName(v string) bool {
	return safeCommandRe.MatchString(strings.TrimSpace(v))
}

// allowedEngineCommands is the fixed per-engine command-name whitelist. The
// settings API only accepts these exact bare names (never arbitrary PATH
// commands such as sh/curl).
var allowedEngineCommands = map[string]map[string]bool{
	"piper":    {"piper": true},
	"kokoro":   {"python3": true, "python": true},
	"edge-tts": {"edge-tts": true},
	"ffmpeg":   {"ffmpeg": true},
}

func validEngineCommand(kind, v string) bool {
	v = strings.TrimSpace(v)
	if !validCommandName(v) {
		return false
	}
	allowed, ok := allowedEngineCommands[kind]
	return ok && allowed[v]
}

// New loads settings and secrets, opens the cache and returns a ready Service.
func New(st *store.Store, opts ...Options) (*Service, error) {
	if st == nil {
		return nil, errors.New("store required")
	}
	var o Options
	if len(opts) > 0 {
		o = opts[0]
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	s := &Service{st: st, opts: o}
	s.settings = model.DefaultSettings(st.Dir())
	s.settings.Piper.ModelDir = st.ModelsDir()
	if err := st.LoadConfig(&s.settings); err != nil {
		return nil, fmt.Errorf("load config: %w", err)
	}
	// Normalise defaults for fields added in later versions.
	if s.settings.Version == 0 {
		s.settings = model.DefaultSettings(st.Dir())
		s.settings.Piper.ModelDir = st.ModelsDir()
	}
	if s.settings.MaxChars == 0 {
		s.settings.MaxChars = 1200
	}
	if s.settings.TimeoutSec == 0 {
		s.settings.TimeoutSec = 20
	}
	if s.settings.MaxConcurrency == 0 {
		s.settings.MaxConcurrency = 2
	}
	if s.settings.CacheMaxMB == 0 {
		s.settings.CacheMaxMB = 64
	}
	if s.settings.MaxDurationSec == 0 {
		s.settings.MaxDurationSec = 60
	}
	if s.settings.DefaultSpeed == 0 {
		s.settings.DefaultSpeed = 1
	}
	if s.settings.Piper.ModelDir == "" {
		s.settings.Piper.ModelDir = st.ModelsDir()
	}
	if s.settings.Kokoro.Python == "" {
		s.settings.Kokoro.Python = "python3"
	}
	if s.settings.Kokoro.ModelDir == "" {
		s.settings.Kokoro.ModelDir = st.KokoroModelsDir()
	}
	if s.settings.Kokoro.ModelFile == "" {
		s.settings.Kokoro.ModelFile = "kokoro-v1.0.onnx"
	}
	if s.settings.Kokoro.VoicesFile == "" {
		s.settings.Kokoro.VoicesFile = "voices-v1.0.bin"
	}
	if s.settings.Kokoro.DefaultVoice == "" {
		s.settings.Kokoro.DefaultVoice = "af_heart"
	}
	if s.settings.EdgeTTS.Binary == "" {
		s.settings.EdgeTTS.Binary = "edge-tts"
	}
	if s.settings.EdgeTTS.FFmpeg == "" {
		s.settings.EdgeTTS.FFmpeg = "ffmpeg"
	}
	if s.settings.EdgeTTS.DefaultVoice == "" {
		s.settings.EdgeTTS.DefaultVoice = "en-US-JennyNeural"
	}
	if len(s.settings.FallbackOrder) == 0 {
		s.settings.FallbackOrder = model.DefaultFallbackOrder()
	}
	if err := st.LoadModelState(&s.modelState); err != nil {
		return nil, fmt.Errorf("load model state: %w", err)
	}
	if s.modelState.Engines == nil {
		s.modelState.Engines = map[string]model.EngineState{}
	}
	s.tracker = tts.NewProcTracker()
	if s.settings.Piper.SpeakerID == 0 {
		// 0 is a valid explicit speaker for multi-speaker models, but the zero
		// value for an unset field means "let Piper decide".
		s.settings.Piper.SpeakerID = -1
	}
	if s.settings.Backend == "" {
		s.settings.Backend = model.BackendPiper
	}
	if err := st.LoadSecrets(&s.secrets); err != nil {
		return nil, fmt.Errorf("load secrets: %w", err)
	}
	c, err := cache.New(st.CacheDir(), int64(s.settings.CacheMaxMB)<<20)
	if err != nil {
		return nil, err
	}
	s.cache = c
	s.resetSem(s.settings.MaxConcurrency)
	return s, nil
}

func (s *Service) resetSem(n int) {
	if n < MinConcurrency {
		n = MinConcurrency
	}
	if n > MaxConcurrency {
		n = MaxConcurrency
	}
	s.semMu.Lock()
	s.sem = make(chan struct{}, n)
	s.semMu.Unlock()
}

func (s *Service) currentSem() chan struct{} {
	s.semMu.Lock()
	defer s.semMu.Unlock()
	return s.sem
}

func (s *Service) logf(level, format string, args ...any) {
	msg := tts.SanitizeSummary(fmt.Sprintf(format, args...), 300,
		s.secrets.OpenAIKey, s.secrets.AzureKey, s.secrets.LocalOpenAIKey)
	entry := LogEntry{Time: s.opts.Now().UTC().Format(time.RFC3339), Level: level, Message: msg}
	s.logMu.Lock()
	s.logs = append(s.logs, entry)
	if len(s.logs) > 200 {
		s.logs = s.logs[len(s.logs)-200:]
	}
	s.logMu.Unlock()
}

// Logs returns a copy of the recent sanitised log lines.
func (s *Service) Logs() []LogEntry {
	s.logMu.Lock()
	defer s.logMu.Unlock()
	out := make([]LogEntry, len(s.logs))
	copy(out, s.logs)
	return out
}

// Settings returns a copy of the current settings.
func (s *Service) Settings() model.Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings
}

// Secrets returns a copy of the current secrets (in-process use only).
func (s *Service) Secrets() model.Secrets {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.secrets
}

// CredentialStatus returns masked credential metadata for all providers.
func (s *Service) CredentialStatus() model.CredentialStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	return model.CredentialStatus{
		model.ProviderOpenAI:    maskView(model.ProviderOpenAI, s.secrets.OpenAIKey),
		model.ProviderAzure:     maskView(model.ProviderAzure, s.secrets.AzureKey),
		model.ProviderLocalOpen: maskView(model.ProviderLocalOpen, s.secrets.LocalOpenAIKey),
	}
}

func maskView(provider, key string) model.CredentialView {
	v := model.CredentialView{Provider: provider, HasKey: key != ""}
	if key != "" {
		if len(key) <= 4 {
			v.MaskedTail = "****"
		} else {
			v.MaskedTail = key[len(key)-4:]
		}
	}
	return v
}

// UpdateSettings validates and applies a partial settings update. Changing an
// online endpoint (or local OpenAI endpoint) clears the corresponding stored
// credential so a key can never be sent to a newly configured destination.
func (s *Service) UpdateSettings(patch model.SettingsPatch) (model.Settings, []string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.settings
	if patch.Backend != nil {
		b := strings.TrimSpace(*patch.Backend)
		if !model.IsBackend(b) {
			return next, nil, &model.ValidationError{Message: "不支持的合成后端"}
		}
		next.Backend = b
	}
	if patch.OnlineEnabled != nil {
		next.OnlineEnabled = *patch.OnlineEnabled
	}
	if patch.MaxChars != nil {
		if *patch.MaxChars < MinMaxChars || *patch.MaxChars > MaxMaxChars {
			return next, nil, &model.ValidationError{Message: fmt.Sprintf("文本长度上限需在 %d-%d 之间", MinMaxChars, MaxMaxChars)}
		}
		next.MaxChars = *patch.MaxChars
	}
	if patch.TimeoutSec != nil {
		if *patch.TimeoutSec < MinTimeoutSec || *patch.TimeoutSec > MaxTimeoutSec {
			return next, nil, &model.ValidationError{Message: fmt.Sprintf("单次超时需在 %d-%d 秒之间", MinTimeoutSec, MaxTimeoutSec)}
		}
		next.TimeoutSec = *patch.TimeoutSec
	}
	if patch.MaxConcurrency != nil {
		if *patch.MaxConcurrency < MinConcurrency || *patch.MaxConcurrency > MaxConcurrency {
			return next, nil, &model.ValidationError{Message: fmt.Sprintf("最大并发需在 %d-%d 之间", MinConcurrency, MaxConcurrency)}
		}
		next.MaxConcurrency = *patch.MaxConcurrency
	}
	if patch.CacheMaxMB != nil {
		if *patch.CacheMaxMB < MinCacheMB || *patch.CacheMaxMB > MaxCacheMB {
			return next, nil, &model.ValidationError{Message: fmt.Sprintf("缓存上限需在 %d-%d MB 之间", MinCacheMB, MaxCacheMB)}
		}
		next.CacheMaxMB = *patch.CacheMaxMB
	}
	if patch.MaxDurationSec != nil {
		if *patch.MaxDurationSec < MinMaxDurationSec || *patch.MaxDurationSec > MaxMaxDurationSec {
			return next, nil, &model.ValidationError{Message: fmt.Sprintf("音频时长上限需在 %d-%d 秒之间", MinMaxDurationSec, MaxMaxDurationSec)}
		}
		next.MaxDurationSec = *patch.MaxDurationSec
	}
	if patch.DefaultSpeed != nil {
		if *patch.DefaultSpeed < MinSpeed || *patch.DefaultSpeed > MaxSpeed {
			return next, nil, &model.ValidationError{Message: "默认语速需在 0.5-2.0 之间"}
		}
		next.DefaultSpeed = *patch.DefaultSpeed
	}
	if patch.FallbackEnabled != nil {
		next.FallbackEnabled = *patch.FallbackEnabled
	}
	if patch.FallbackOrder != nil {
		// Validated after all patches are applied so enabling Edge TTS and
		// granting fallback consent in the same request works atomically.
		next.FallbackOrder = append([]string(nil), (*patch.FallbackOrder)...)
	}
	if patch.Kokoro != nil {
		k := next.Kokoro
		if patch.Kokoro.Python != nil {
			v := strings.TrimSpace(*patch.Kokoro.Python)
			if !validEngineCommand("kokoro", v) {
				return next, nil, &model.ValidationError{Message: "Kokoro Python 仅允许白名单命令名（python3 / python），禁止任意路径或其它命令"}
			}
			k.Python = v
		}
		if patch.Kokoro.ModelDir != nil {
			d := strings.TrimSpace(*patch.Kokoro.ModelDir)
			if d == "" || len(d) > 512 || hasControl(d) || !filepath.IsAbs(d) || filepath.Clean(d) != s.st.KokoroModelsDir() {
				return next, nil, &model.ValidationError{Message: "Kokoro 模型目录仅允许插件私有目录"}
			}
			k.ModelDir = filepath.Clean(d)
		}
		if patch.Kokoro.ModelID != nil {
			v := strings.TrimSpace(*patch.Kokoro.ModelID)
			if len(v) > 64 || hasControl(v) || (v != "" && !modelIDRe.MatchString(v)) {
				return next, nil, &model.ValidationError{Message: "Kokoro 模型 ID 不合法"}
			}
			k.ModelID = v
		}
		if patch.Kokoro.ModelFile != nil {
			v := strings.TrimSpace(*patch.Kokoro.ModelFile)
			if !validKokoroFileRef(v, ".onnx") {
				return next, nil, &model.ValidationError{Message: "Kokoro 模型文件名不合法"}
			}
			k.ModelFile = v
		}
		if patch.Kokoro.VoicesFile != nil {
			v := strings.TrimSpace(*patch.Kokoro.VoicesFile)
			if !validKokoroFileRef(v, ".bin") {
				return next, nil, &model.ValidationError{Message: "Kokoro 音色文件名不合法"}
			}
			k.VoicesFile = v
		}
		if patch.Kokoro.DefaultVoice != nil {
			v := strings.TrimSpace(*patch.Kokoro.DefaultVoice)
			if len(v) > 64 || hasControl(v) {
				return next, nil, &model.ValidationError{Message: "Kokoro 默认音色不合法"}
			}
			k.DefaultVoice = v
		}
		next.Kokoro = k
	}
	if patch.EdgeTTS != nil {
		et := next.EdgeTTS
		if patch.EdgeTTS.Binary != nil {
			v := strings.TrimSpace(*patch.EdgeTTS.Binary)
			if !validEngineCommand("edge-tts", v) {
				return next, nil, &model.ValidationError{Message: "edge-tts 仅允许白名单命令名（edge-tts），禁止任意路径或其它命令"}
			}
			et.Binary = v
		}
		if patch.EdgeTTS.FFmpeg != nil {
			v := strings.TrimSpace(*patch.EdgeTTS.FFmpeg)
			if !validEngineCommand("ffmpeg", v) {
				return next, nil, &model.ValidationError{Message: "ffmpeg 仅允许白名单命令名（ffmpeg），禁止任意路径或其它命令"}
			}
			et.FFmpeg = v
		}
		if patch.EdgeTTS.DefaultVoice != nil {
			v := strings.TrimSpace(*patch.EdgeTTS.DefaultVoice)
			if len(v) > 64 || hasControl(v) || !azureVoiceOK(v) {
				return next, nil, &model.ValidationError{Message: "Edge TTS 默认音色格式无效（示例 en-US-JennyNeural）"}
			}
			et.DefaultVoice = v
		}
		if patch.EdgeTTS.Enabled != nil {
			et.Enabled = *patch.EdgeTTS.Enabled
		}
		if patch.EdgeTTS.AllowFallback != nil {
			et.AllowFallback = *patch.EdgeTTS.AllowFallback
		}
		if et.AllowFallback && !et.Enabled {
			return next, nil, &model.ValidationError{Message: "授权 Edge TTS 参与自动降级前必须显式启用 Edge TTS"}
		}
		next.EdgeTTS = et
	}
	if patch.Piper != nil {
		p := next.Piper
		if patch.Piper.Binary != nil {
			b := strings.TrimSpace(*patch.Piper.Binary)
			if !validEngineCommand("piper", b) {
				return next, nil, &model.ValidationError{Message: "Piper 可执行文件仅允许白名单命令名（piper），禁止任意路径或其它命令"}
			}
			p.Binary = b
		}
		if patch.Piper.ModelDir != nil {
			d := strings.TrimSpace(*patch.Piper.ModelDir)
			if d == "" || len(d) > 512 || hasControl(d) || !filepath.IsAbs(d) || filepath.Clean(d) != s.st.ModelsDir() {
				return next, nil, &model.ValidationError{Message: "Piper 模型目录仅允许插件私有目录"}
			}
			p.ModelDir = filepath.Clean(d)
		}
		if patch.Piper.DefaultVoice != nil {
			v := strings.TrimSpace(*patch.Piper.DefaultVoice)
			if len(v) > 64 || hasControl(v) {
				return next, nil, &model.ValidationError{Message: "Piper 默认音色不合法"}
			}
			p.DefaultVoice = v
		}
		if patch.Piper.SpeakerID != nil {
			if *patch.Piper.SpeakerID < -1 || *patch.Piper.SpeakerID > 999 {
				return next, nil, &model.ValidationError{Message: "Piper 说话人编号需在 -1-999 之间（-1 表示自动）"}
			}
			p.SpeakerID = *patch.Piper.SpeakerID
		}
		next.Piper = p
	}
	reset := map[string]bool{}
	if patch.LocalOpenAI != nil {
		c := next.LocalOpenAI
		if patch.LocalOpenAI.BaseURL != nil {
			raw := strings.TrimSpace(*patch.LocalOpenAI.BaseURL)
			u, err := ssrf.ValidateLocalURL(raw)
			if err != nil {
				return next, nil, &model.ValidationError{Message: "本机 OpenAI 兼容地址无效：" + err.Error()}
			}
			if u.String() != strings.TrimRight(s.settings.LocalOpenAI.BaseURL, "/") {
				reset[model.ProviderLocalOpen] = true
			}
			c.BaseURL = u.String()
		}
		if patch.LocalOpenAI.Model != nil {
			m := strings.TrimSpace(*patch.LocalOpenAI.Model)
			if len(m) > 128 || hasControl(m) {
				return next, nil, &model.ValidationError{Message: "模型名称不合法"}
			}
			c.Model = m
		}
		if patch.LocalOpenAI.DefaultVoice != nil {
			v := strings.TrimSpace(*patch.LocalOpenAI.DefaultVoice)
			if len(v) > 64 || hasControl(v) {
				return next, nil, &model.ValidationError{Message: "默认音色不合法"}
			}
			c.DefaultVoice = v
		}
		next.LocalOpenAI = c
	}
	if patch.OnlineOpenAI != nil {
		c := next.OnlineOpenAI
		if patch.OnlineOpenAI.BaseURL != nil {
			raw := strings.TrimSpace(*patch.OnlineOpenAI.BaseURL)
			u, err := ssrf.ValidateOnlineURL(raw, s.opts.AllowLoopback)
			if err != nil {
				return next, nil, &model.ValidationError{Message: "在线 OpenAI 兼容地址无效：" + err.Error()}
			}
			if u.String() != strings.TrimRight(s.settings.OnlineOpenAI.BaseURL, "/") {
				reset[model.ProviderOpenAI] = true
			}
			c.BaseURL = u.String()
		}
		if patch.OnlineOpenAI.Model != nil {
			m := strings.TrimSpace(*patch.OnlineOpenAI.Model)
			if len(m) > 128 || hasControl(m) {
				return next, nil, &model.ValidationError{Message: "模型名称不合法"}
			}
			c.Model = m
		}
		if patch.OnlineOpenAI.DefaultVoice != nil {
			v := strings.TrimSpace(*patch.OnlineOpenAI.DefaultVoice)
			if len(v) > 64 || hasControl(v) {
				return next, nil, &model.ValidationError{Message: "默认音色不合法"}
			}
			c.DefaultVoice = v
		}
		next.OnlineOpenAI = c
	}
	if patch.Azure != nil {
		c := next.Azure
		if patch.Azure.Region != nil {
			r := strings.ToLower(strings.TrimSpace(*patch.Azure.Region))
			if r != "" && !azureRegionOK(r) {
				return next, nil, &model.ValidationError{Message: "Azure 区域格式无效（示例 eastasia）"}
			}
			if r != s.settings.Azure.Region {
				reset[model.ProviderAzure] = true
			}
			c.Region = r
		}
		if patch.Azure.Endpoint != nil {
			raw := strings.TrimSpace(*patch.Azure.Endpoint)
			if raw != "" {
				u, err := ssrf.ValidateOnlineURL(raw, s.opts.AllowLoopback)
				if err != nil {
					return next, nil, &model.ValidationError{Message: "Azure 端点地址无效：" + err.Error()}
				}
				raw = u.String()
			}
			if raw != s.settings.Azure.Endpoint {
				reset[model.ProviderAzure] = true
			}
			c.Endpoint = raw
		}
		if patch.Azure.DefaultVoice != nil {
			v := strings.TrimSpace(*patch.Azure.DefaultVoice)
			if len(v) > 64 || hasControl(v) || !azureVoiceOK(v) {
				return next, nil, &model.ValidationError{Message: "Azure 默认音色格式无效（示例 en-US-JennyNeural）"}
			}
			c.DefaultVoice = v
		}
		next.Azure = c
	}
	if !model.IsBackend(next.Backend) {
		return next, nil, &model.ValidationError{Message: "不支持的合成后端"}
	}
	if next.EdgeTTS.Enabled && !next.OnlineEnabled {
		return next, nil, &model.OnlineDisabledError{Message: "Edge TTS 属于在线服务，需同时启用“允许在线合成”"}
	}
	if model.IsOnlineBackend(next.Backend) && !next.OnlineEnabled {
		return next, nil, &model.OnlineDisabledError{Message: "在线合成默认关闭；启用“允许在线合成”后才能选择在线后端"}
	}
	if next.Backend == model.BackendEdgeTTS && !next.EdgeTTS.Enabled {
		return next, nil, &model.OnlineDisabledError{Message: "Edge TTS 默认关闭，请显式启用 edgeTTS.enabled"}
	}
	if patch.FallbackOrder != nil || patch.OnlineEnabled != nil || patch.EdgeTTS != nil {
		order, err := validateFallbackOrder(next.FallbackOrder, next.OnlineEnabled, next.EdgeTTS.Enabled, next.EdgeTTS.AllowFallback)
		if err != nil {
			return next, nil, err
		}
		next.FallbackOrder = order
	}

	// Persist config first, then apply credential resets.
	next.UpdatedAt = s.opts.Now().UTC()
	prevSettings := s.settings
	if err := s.st.SaveConfig(next); err != nil {
		return prevSettings, nil, &model.BackendError{Message: "无法保存配置"}
	}
	var resetProviders []string
	if len(reset) > 0 {
		secrets := s.secrets
		if reset[model.ProviderOpenAI] && secrets.OpenAIKey != "" {
			secrets.OpenAIKey = ""
			resetProviders = append(resetProviders, model.ProviderOpenAI)
		}
		if reset[model.ProviderAzure] && secrets.AzureKey != "" {
			secrets.AzureKey = ""
			resetProviders = append(resetProviders, model.ProviderAzure)
		}
		if reset[model.ProviderLocalOpen] && secrets.LocalOpenAIKey != "" {
			secrets.LocalOpenAIKey = ""
			resetProviders = append(resetProviders, model.ProviderLocalOpen)
		}
		if len(resetProviders) > 0 {
			secrets.UpdatedAt = s.opts.Now().UTC()
			if err := s.st.SaveSecrets(secrets); err != nil {
				// Roll back config so the key is not left bound to a new endpoint.
				_ = s.st.SaveConfig(prevSettings)
				return prevSettings, nil, &model.BackendError{Message: "无法保存凭据变更"}
			}
			s.secrets = secrets
		}
	}
	s.settings = next
	if next.MaxConcurrency != prevSettings.MaxConcurrency {
		s.resetSem(next.MaxConcurrency)
	}
	if next.CacheMaxMB != prevSettings.CacheMaxMB {
		s.cache.SetMaxBytes(int64(next.CacheMaxMB) << 20)
	}
	s.logf("info", "settings updated: backend=%s onlineEnabled=%v maxChars=%d", next.Backend, next.OnlineEnabled, next.MaxChars)
	return next, resetProviders, nil
}

func validKokoroFileRef(v, ext string) bool {
	if v == "" || len(v) > 128 || hasControl(v) || !strings.HasSuffix(strings.ToLower(v), ext) {
		return false
	}
	if filepath.IsAbs(v) {
		return !strings.Contains(v, "..")
	}
	return safeModelFileName(v)
}

// validateFallbackOrder checks that every entry is a known backend, has no
// duplicates, and that online/paid backends only appear with explicit consent.
func validateFallbackOrder(order []string, onlineEnabled, edgeEnabled, edgeFallback bool) ([]string, error) {
	if len(order) == 0 {
		return model.DefaultFallbackOrder(), nil
	}
	if len(order) > len(model.Backends()) {
		return nil, &model.ValidationError{Message: "自动降级优先级列表过长"}
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(order))
	for _, raw := range order {
		b := strings.TrimSpace(raw)
		if !model.IsBackend(b) {
			return nil, &model.ValidationError{Message: "自动降级列表包含未知后端：" + b}
		}
		if seen[b] {
			return nil, &model.ValidationError{Message: "自动降级列表包含重复后端：" + b}
		}
		seen[b] = true
		if model.IsOnlineBackend(b) && !onlineEnabled {
			return nil, &model.ValidationError{Message: "自动降级列表包含在线后端但未启用在线合成：" + b}
		}
		if b == model.BackendEdgeTTS && (!edgeEnabled || !edgeFallback) {
			return nil, &model.ValidationError{Message: "自动降级列表包含 Edge TTS 但未显式启用并授权参与回退"}
		}
		out = append(out, b)
	}
	return out, nil
}

func hasControl(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func azureRegionOK(r string) bool {
	if len(r) < 2 || len(r) > 32 {
		return false
	}
	for _, c := range r {
		if !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

func azureVoiceOK(v string) bool {
	parts := strings.Split(v, "-")
	if len(parts) < 3 || len(parts) > 4 {
		return false
	}
	if len(parts[0]) < 2 || len(parts[0]) > 3 || len(parts[1]) < 2 || len(parts[1]) > 4 || len(parts[2]) < 2 || len(parts[2]) > 32 {
		return false
	}
	for _, p := range parts {
		for _, c := range p {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) {
				return false
			}
		}
	}
	return true
}

// SetCredential stores or clears (empty key) the credential for provider.
func (s *Service) SetCredential(provider, apiKey string) (model.CredentialView, error) {
	provider = strings.ToLower(strings.TrimSpace(provider))
	if !model.IsProvider(provider) {
		return model.CredentialView{}, &model.ValidationError{Message: "不支持的凭据提供方"}
	}
	key := strings.TrimSpace(apiKey)
	if len(key) > 512 || hasControl(key) {
		return model.CredentialView{}, &model.ValidationError{Message: "API Key 格式不合法"}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	secrets := s.secrets
	switch provider {
	case model.ProviderOpenAI:
		secrets.OpenAIKey = key
	case model.ProviderAzure:
		secrets.AzureKey = key
	case model.ProviderLocalOpen:
		secrets.LocalOpenAIKey = key
	}
	secrets.UpdatedAt = s.opts.Now().UTC()
	if err := s.st.SaveSecrets(secrets); err != nil {
		return model.CredentialView{}, &model.BackendError{Message: "无法保存凭据"}
	}
	s.secrets = secrets
	if key == "" {
		s.logf("info", "credential cleared: provider=%s", provider)
	} else {
		s.logf("info", "credential updated: provider=%s", provider)
	}
	return maskView(provider, key), nil
}

// buildEngine constructs an Engine for backend from current settings/secrets.
func (s *Service) buildEngine(backend string) (tts.Engine, error) {
	if s.opts.EngineFactory != nil {
		return s.opts.EngineFactory(s, backend)
	}
	s.mu.Lock()
	cfg := s.settings
	sec := s.secrets
	s.mu.Unlock()
	timeout := time.Duration(cfg.TimeoutSec) * time.Second
	switch backend {
	case model.BackendPiper:
		var enabled []string
		s.modelMu.Lock()
		est, configured := s.modelState.Engines[model.BackendPiper]
		s.modelMu.Unlock()
		if configured && est.Configured {
			enabled = append([]string{}, est.Enabled...)
			if len(enabled) == 0 {
				enabled = []string{}
			}
		}
		return &tts.PiperEngine{Cfg: cfg.Piper, TmpDir: s.st.TmpDir(), Timeout: timeout, Tracker: s.tracker, Enabled: enabled}, nil
	case model.BackendKokoro:
		return &tts.KokoroEngine{Cfg: cfg.Kokoro, TmpDir: s.st.TmpDir(), Timeout: timeout, Tracker: s.tracker}, nil
	case model.BackendEdgeTTS:
		return &tts.EdgeEngine{Cfg: cfg.EdgeTTS, TmpDir: s.st.TmpDir(), Timeout: timeout, Tracker: s.tracker}, nil
	case model.BackendLocalOpen:
		return &tts.OpenAIEngine{
			Cfg: tts.OpenAIConfig{
				Local:        true,
				BaseURL:      cfg.LocalOpenAI.BaseURL,
				Model:        cfg.LocalOpenAI.Model,
				DefaultVoice: cfg.LocalOpenAI.DefaultVoice,
				APIKey:       sec.LocalOpenAIKey,
				AllowLoop:    s.opts.AllowLoopback,
			},
			Timeout: timeout,
		}, nil
	case model.BackendOpenAI:
		return &tts.OpenAIEngine{
			Cfg: tts.OpenAIConfig{
				Local:        false,
				BaseURL:      cfg.OnlineOpenAI.BaseURL,
				Model:        cfg.OnlineOpenAI.Model,
				DefaultVoice: cfg.OnlineOpenAI.DefaultVoice,
				APIKey:       sec.OpenAIKey,
				AllowLoop:    s.opts.AllowLoopback,
			},
			Timeout: timeout,
		}, nil
	case model.BackendAzure:
		return &tts.AzureEngine{
			Region:       cfg.Azure.Region,
			Endpoint:     cfg.Azure.Endpoint,
			DefaultVoice: cfg.Azure.DefaultVoice,
			APIKey:       sec.AzureKey,
			AllowLoop:    s.opts.AllowLoopback,
			Timeout:      timeout,
		}, nil
	}
	return nil, &model.ValidationError{Message: "不支持的合成后端"}
}

// Voices returns voices for the active backend and all configured backends.
func (s *Service) Voices(ctx context.Context) model.VoicesResponse {
	cfg := s.Settings()
	byBackend := map[string][]model.Voice{}
	for _, b := range model.Backends() {
		if model.IsOnlineBackend(b) && !cfg.OnlineEnabled {
			byBackend[b] = []model.Voice{}
			continue
		}
		if b == model.BackendEdgeTTS && !cfg.EdgeTTS.Enabled {
			byBackend[b] = []model.Voice{}
			continue
		}
		eng, err := s.buildEngine(b)
		if err != nil {
			continue
		}
		vctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		byBackend[b] = eng.Voices(vctx)
		cancel()
	}
	active := byBackend[cfg.Backend]
	if active == nil {
		active = []model.Voice{}
	}
	defVoice := ""
	switch cfg.Backend {
	case model.BackendPiper:
		defVoice = cfg.Piper.DefaultVoice
		if defVoice == "" && len(active) > 0 {
			defVoice = active[0].ID
		}
	case model.BackendKokoro:
		defVoice = cfg.Kokoro.DefaultVoice
	case model.BackendEdgeTTS:
		defVoice = cfg.EdgeTTS.DefaultVoice
	case model.BackendLocalOpen:
		defVoice = cfg.LocalOpenAI.DefaultVoice
	case model.BackendOpenAI:
		defVoice = cfg.OnlineOpenAI.DefaultVoice
	case model.BackendAzure:
		defVoice = cfg.Azure.DefaultVoice
	}
	return model.VoicesResponse{
		ActiveBackend: cfg.Backend,
		DefaultVoice:  defVoice,
		DefaultSpeed:  cfg.DefaultSpeed,
		Voices:        active,
		ByBackend:     byBackend,
		Backends:      model.Backends(),
		OnlineEnabled: cfg.OnlineEnabled,
	}
}

// Status builds the full status snapshot.
func (s *Service) Status(ctx context.Context) model.Status {
	cfg := s.Settings()
	backends := map[string]model.BackendStatus{}
	for _, b := range model.Backends() {
		if model.IsOnlineBackend(b) && !cfg.OnlineEnabled {
			backends[b] = model.BackendStatus{Name: b, Online: true, Paid: model.IsPaidBackend(b), Detail: "在线合成默认关闭"}
			continue
		}
		eng, err := s.buildEngine(b)
		if err != nil {
			backends[b] = model.BackendStatus{Name: b, Online: model.IsOnlineBackend(b), Paid: model.IsPaidBackend(b), Detail: err.Error()}
			continue
		}
		sctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		bs := eng.Status(sctx)
		cancel()
		if b == model.BackendPiper || b == model.BackendKokoro || b == model.BackendEdgeTTS {
			if s.tracker != nil {
				n, mem := s.tracker.Stats(b)
				bs.Running, bs.MemoryBytes = n > 0, mem
			}
		}
		bs.Paid = model.IsPaidBackend(b)
		backends[b] = bs
	}
	cs := s.cache.Stats()
	return model.Status{
		OK:              true,
		Version:         model.Version,
		ActiveBackend:   cfg.Backend,
		OnlineEnabled:   cfg.OnlineEnabled,
		FallbackEnabled: cfg.FallbackEnabled,
		FallbackOrder:   append([]string(nil), cfg.FallbackOrder...),
		Backends:        backends,
		Cache:           model.CacheStats{Entries: cs.Entries, Bytes: cs.Bytes, MaxBytes: cs.MaxBytes, MaxEntries: cs.MaxEntries},
		InFlight:        int(s.inflight.Load()),
		MaxConcurrency:  cfg.MaxConcurrency,
		MaxChars:        cfg.MaxChars,
		TimeoutSec:      cfg.TimeoutSec,
		MaxDurationSec:  cfg.MaxDurationSec,
		DefaultSpeed:    cfg.DefaultSpeed,
		Time:            s.opts.Now().UTC().Format(time.RFC3339),
	}
}

// ClearCache removes all cached audio.
func (s *Service) ClearCache() (int, int64, error) {
	removed, freed, err := s.cache.Clear()
	if err != nil {
		return removed, freed, &model.BackendError{Message: "清空缓存失败"}
	}
	s.logf("info", "cache cleared: removed=%d freedBytes=%d", removed, freed)
	return removed, freed, nil
}

// Audio returns cached audio bytes and metadata for id.
func (s *Service) Audio(id string) ([]byte, cache.Entry, error) {
	return s.cache.Open(id)
}

// ValidateText normalises and validates input text.
func ValidateText(text string, maxChars int) (string, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return "", &model.ValidationError{Message: "文本不能为空"}
	}
	if !utf8.ValidString(text) {
		return "", &model.ValidationError{Message: "文本编码无效"}
	}
	for _, r := range text {
		if r == '\n' || r == '\r' || r == '\t' {
			continue
		}
		if r < 0x20 || r == 0x7f {
			return "", &model.ValidationError{Message: "文本包含不支持的控制字符"}
		}
		if unicode.Is(unicode.Cs, r) {
			return "", &model.ValidationError{Message: "文本包含无效字符"}
		}
	}
	if n := utf8.RuneCountInString(text); n > maxChars {
		return "", &model.TooLongError{Message: fmt.Sprintf("文本长度 %d 超过上限 %d 字符", n, maxChars)}
	}
	return text, nil
}

func normalizeSpeed(speed, def float64) (float64, error) {
	if speed == 0 {
		speed = def
	}
	if speed == 0 {
		speed = 1
	}
	if speed < MinSpeed || speed > MaxSpeed {
		return 0, &model.ValidationError{Message: "语速需在 0.5-2.0 之间"}
	}
	return speed, nil
}

func (s *Service) resolveBackend(requested string, cfg model.Settings) (string, error) {
	b := strings.TrimSpace(requested)
	if b == "" {
		b = cfg.Backend
	}
	if !model.IsBackend(b) {
		return "", &model.ValidationError{Message: "不支持的合成后端"}
	}
	if model.IsOnlineBackend(b) && !cfg.OnlineEnabled {
		return "", &model.OnlineDisabledError{Message: "在线合成默认关闭，已拒绝外发请求；如需在线合成请在配置中显式启用"}
	}
	if b == model.BackendEdgeTTS && !cfg.EdgeTTS.Enabled {
		return "", &model.OnlineDisabledError{Message: "Edge TTS 默认关闭，请显式启用后再使用"}
	}
	return b, nil
}

func cacheKey(backend, identity, voice string, speed float64, text string) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00%s\x00%s\x00%s\x00%s", backend, identity, voice, strconv.FormatFloat(speed, 'f', 3, 64), text)
	return hex.EncodeToString(h.Sum(nil))
}

func (s *Service) identityFor(backend string, cfg model.Settings) string {
	switch backend {
	case model.BackendPiper:
		return cfg.Piper.ModelDir
	case model.BackendKokoro:
		return cfg.Kokoro.ModelDir + "|" + cfg.Kokoro.ModelFile + "|" + cfg.Kokoro.VoicesFile
	case model.BackendEdgeTTS:
		return "edge-tts|" + cfg.EdgeTTS.Binary
	case model.BackendLocalOpen:
		return strings.TrimRight(cfg.LocalOpenAI.BaseURL, "/") + "|" + cfg.LocalOpenAI.Model
	case model.BackendOpenAI:
		return strings.TrimRight(cfg.OnlineOpenAI.BaseURL, "/") + "|" + cfg.OnlineOpenAI.Model
	case model.BackendAzure:
		ep := cfg.Azure.Endpoint
		if ep == "" {
			ep = cfg.Azure.Region
		}
		return ep
	}
	return ""
}

// Synthesize validates limits, checks the cache, acquires a concurrency slot,
// calls the selected backend, validates the WAV output and caches it.
func (s *Service) Synthesize(ctx context.Context, req model.SynthesizeRequest) (model.SynthesisMeta, error) {
	cfg := s.Settings()
	text, err := ValidateText(req.Text, cfg.MaxChars)
	if err != nil {
		return model.SynthesisMeta{}, err
	}
	speed, err := normalizeSpeed(req.Speed, cfg.DefaultSpeed)
	if err != nil {
		return model.SynthesisMeta{}, err
	}
	backend, err := s.resolveBackend(req.Backend, cfg)
	if err != nil {
		return model.SynthesisMeta{}, err
	}
	if f := strings.ToLower(strings.TrimSpace(req.Format)); f != "" && f != "wav" {
		return model.SynthesisMeta{}, &model.ValidationError{Message: "目前仅支持 wav 音频格式"}
	}
	chars := utf8.RuneCountInString(text)
	chain := []string{backend}
	if cfg.FallbackEnabled && !req.NoFallback {
		for _, fb := range cfg.FallbackOrder {
			if fb == backend {
				continue
			}
			// A per-request fallback never widens policy: online/paid backends
			// are only eligible when explicitly enabled and listed in the order.
			if model.IsOnlineBackend(fb) && (!cfg.OnlineEnabled || model.IsPaidBackend(fb)) {
				continue
			}
			if fb == model.BackendEdgeTTS && (!cfg.EdgeTTS.Enabled || !cfg.EdgeTTS.AllowFallback) {
				continue
			}
			chain = append(chain, fb)
		}
	}
	var lastErr error
	for i, candidate := range chain {
		// An explicitly requested online backend must not silently fall back to
		// another backend; only the active/local chain may degrade.
		if i > 0 && model.IsOnlineBackend(backend) {
			break
		}
		meta, data, err := s.synthesizeOne(ctx, candidate, req, cfg, text, speed, chars)
		if err == nil {
			if i > 0 {
				meta.FallbackFrom = backend
				s.logf("warn", "synthesize fallback from=%s to=%s", backend, candidate)
			}
			return s.finishMeta(meta, data, req.IncludeData), nil
		}
		lastErr = err
		// Only backend-side failures are retryable; validation/policy errors stop.
		if !isFallbackEligible(err) {
			return model.SynthesisMeta{}, err
		}
		if i+1 < len(chain) {
			s.logf("warn", "synthesize fallback next after backend=%s err=%s", candidate, err.Error())
		}
	}
	return model.SynthesisMeta{}, lastErr
}

func isFallbackEligible(err error) bool {
	var be *model.BackendError
	var nc *model.NotConfiguredError
	var te *model.TimeoutError
	var ue *model.UpstreamError
	var ia *model.InvalidAudioError
	return errors.As(err, &be) || errors.As(err, &nc) || errors.As(err, &te) || errors.As(err, &ue) || errors.As(err, &ia)
}

func (s *Service) synthesizeOne(ctx context.Context, backend string, req model.SynthesizeRequest, cfg model.Settings, text string, speed float64, chars int) (model.SynthesisMeta, []byte, error) {
	eng, err := s.buildEngine(backend)
	if err != nil {
		return model.SynthesisMeta{}, nil, err
	}
	voice := strings.TrimSpace(req.Voice)
	if voice == "" {
		voice = s.defaultVoice(backend, cfg, eng)
	}
	if len(voice) > 64 || hasControl(voice) {
		return model.SynthesisMeta{}, nil, &model.ValidationError{Message: "音色名称不合法"}
	}
	id := cacheKey(backend, s.identityFor(backend, cfg), voice, speed, text)
	if data, entry, err := s.cache.Open(id); err == nil {
		return model.SynthesisMeta{
			AudioID:    id,
			URL:        "/plugins/local-tts/api/audio/" + id,
			APIPath:    "audio/" + id,
			Backend:    backend,
			Voice:      voice,
			Speed:      speed,
			Format:     "wav",
			Bytes:      int64(len(data)),
			DurationMs: entry.DurationMs,
			Cached:     true,
			SHA256:     entry.SHA256,
			Chars:      chars,
		}, data, nil
	}

	sem := s.currentSem()
	select {
	case sem <- struct{}{}:
	default:
		return model.SynthesisMeta{}, nil, &model.BusyError{Message: "合成并发已达上限，请稍后再试"}
	}
	s.inflight.Add(1)
	defer func() {
		s.inflight.Add(-1)
		<-sem
	}()

	timeout := time.Duration(cfg.TimeoutSec) * time.Second
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	start := time.Now()
	res, err := eng.Synthesize(callCtx, text, tts.Options{
		Voice:       voice,
		Speed:       speed,
		Timeout:     timeout,
		MaxDuration: time.Duration(cfg.MaxDurationSec) * time.Second,
	})
	if err != nil {
		if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			s.logf("warn", "synthesize timeout backend=%s chars=%d", backend, chars)
			return model.SynthesisMeta{}, nil, &model.TimeoutError{Message: "合成超时，请缩短文本或稍后重试"}
		}
		s.logf("warn", "synthesize failed backend=%s err=%s", backend, err.Error())
		return model.SynthesisMeta{}, nil, err
	}
	if res.Audio == nil {
		return model.SynthesisMeta{}, nil, &model.InvalidAudioError{Message: "合成服务未返回音频"}
	}
	if _, err := audio.ValidateWAV(res.Audio, time.Duration(cfg.MaxDurationSec)*time.Second, tts.MaxAudioBytes); err != nil {
		s.logf("warn", "invalid audio backend=%s", backend)
		return model.SynthesisMeta{}, nil, &model.InvalidAudioError{Message: "合成服务返回的音频无效或超出限制"}
	}
	sum := sha256.Sum256(res.Audio)
	sha := hex.EncodeToString(sum[:])
	elapsed := res.DurationMs
	if elapsed <= 0 {
		elapsed = time.Since(start).Milliseconds()
	}
	entry := cache.Entry{
		Backend:    backend,
		Voice:      voice,
		Speed:      speed,
		Format:     "wav",
		DurationMs: elapsed,
		Chars:      chars,
		SHA256:     sha,
	}
	if err := s.cache.Put(id, res.Audio, entry); err != nil {
		if !errors.Is(err, cache.ErrTooLarge) {
			return model.SynthesisMeta{}, nil, &model.BackendError{Message: "无法写入音频缓存"}
		}
		s.logf("warn", "audio exceeds cache budget; not cached bytes=%d", len(res.Audio))
	}
	s.logf("info", "synthesized backend=%s voice=%s chars=%d bytes=%d ms=%d", backend, voice, chars, len(res.Audio), elapsed)
	return model.SynthesisMeta{
		AudioID:    id,
		URL:        "/plugins/local-tts/api/audio/" + id,
		APIPath:    "audio/" + id,
		Backend:    backend,
		Voice:      voice,
		Speed:      speed,
		Format:     "wav",
		Bytes:      int64(len(res.Audio)),
		DurationMs: elapsed,
		Cached:     false,
		SHA256:     sha,
		Chars:      chars,
	}, res.Audio, nil
}

// finishMeta optionally embeds base64 audio for plugin-to-plugin callers that
// cannot read binary through the host broker's JSON envelope.
func (s *Service) finishMeta(meta model.SynthesisMeta, data []byte, include bool) model.SynthesisMeta {
	if !include {
		return meta
	}
	if len(data) > model.MaxInlineBase64RawBytes {
		meta.InlineNote = "音频超过内联上限，请通过 audioId 读取"
		return meta
	}
	meta.DataBase64 = base64.StdEncoding.EncodeToString(data)
	return meta
}

func (s *Service) defaultVoice(backend string, cfg model.Settings, eng tts.Engine) string {
	switch backend {
	case model.BackendPiper:
		if v := strings.TrimSpace(cfg.Piper.DefaultVoice); v != "" {
			return v
		}
		voices := eng.Voices(context.Background())
		if len(voices) > 0 {
			return voices[0].ID
		}
		return ""
	case model.BackendKokoro:
		return cfg.Kokoro.DefaultVoice
	case model.BackendEdgeTTS:
		return cfg.EdgeTTS.DefaultVoice
	case model.BackendLocalOpen:
		return cfg.LocalOpenAI.DefaultVoice
	case model.BackendOpenAI:
		return cfg.OnlineOpenAI.DefaultVoice
	case model.BackendAzure:
		return cfg.Azure.DefaultVoice
	}
	return ""
}

// Preview synthesizes a short sample sentence for voice auditioning.
func (s *Service) Preview(ctx context.Context, req model.SynthesizeRequest) (model.SynthesisMeta, error) {
	if strings.TrimSpace(req.Text) == "" {
		lower := strings.ToLower(req.Voice)
		if strings.HasPrefix(lower, "zh") || strings.Contains(lower, "xiaobei") || strings.Contains(lower, "yunjian") || strings.Contains(lower, "xiaoxiao") || strings.Contains(lower, "yunxi") {
			req.Text = SampleChinese
		} else {
			req.Text = SampleEnglish
		}
	}
	// Preview text is bounded independently so a preview request cannot smuggle
	// a long text past the configured limit.
	cfg := s.Settings()
	if n := utf8.RuneCountInString(strings.TrimSpace(req.Text)); n > cfg.MaxChars {
		return model.SynthesisMeta{}, &model.TooLongError{Message: fmt.Sprintf("试听文本长度 %d 超过上限 %d 字符", n, cfg.MaxChars)}
	}
	return s.Synthesize(ctx, req)
}

// StateDir returns the state directory path.
func (s *Service) StateDir() string { return s.st.Dir() }

// EnsureTempClean removes stale scratch files older than one hour.
func (s *Service) EnsureTempClean() {
	dir := s.st.TmpDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := s.opts.Now().Add(-time.Hour)
	for _, ent := range entries {
		info, err := ent.Info()
		if err == nil && info.ModTime().Before(cutoff) {
			_ = os.RemoveAll(filepath.Join(dir, ent.Name()))
		}
	}
}
