// Package service orchestrates generation, grading, scheduling and settings.
package service

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // IANA database available even on minimal images

	"linuxwebtool.local/daily-english/internal/lexicon"
	"linuxwebtool.local/daily-english/internal/llm"
	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/store"
)

// Version is the plugin version returned by /api/health.
const Version = "0.1.0"

// ErrBusy is returned when a generation is already running.
var ErrBusy = errors.New("generation already in progress")

// ErrNotFound is returned when a day or attempt does not exist.
var ErrNotFound = errors.New("not found")

// ErrConflict is returned for conflicting state transitions.
type ConflictError struct{ Message string }

func (e *ConflictError) Error() string { return e.Message }

// ValidationError marks a bad request payload.
type ValidationError struct{ Message string }

func (e *ValidationError) Error() string { return e.Message }

func invalidf(format string, args ...any) error {
	return &ValidationError{Message: fmt.Sprintf(format, args...)}
}

// CompletedCall carries the raw model content plus metadata.
type CompletedCall struct {
	Content string
	Latency time.Duration
}

// ChatCaller is the single model interaction abstraction. The production
// implementation wraps llm.Client; tests inject scripted callers.
type ChatCaller interface {
	Configured() bool
	Complete(ctx context.Context, messages []llm.Message, temperature float64) (CompletedCall, error)
}

// LLMFactory builds a ChatCaller for the current endpoint + credential.
type LLMFactory func(cfg llm.Config, apiKey string) (ChatCaller, error)

// Service owns all plugin state.
type Service struct {
	store *store.Store

	mu       sync.Mutex
	settings model.Settings
	secret   string

	// genMu serialises generation. genBusy mirrors it for fast 409 replies.
	genMu   sync.Mutex
	genDate string
	genWg   sync.WaitGroup

	// clock is overridable in tests.
	now func() time.Time

	// llmFactory is overridable in tests.
	llmFactory LLMFactory

	// scheduler state
	schedMu              sync.Mutex
	schedStop            chan struct{}
	schedDone            chan struct{}
	schedRunning         bool
	schedStart           time.Time
	schedLastTrigger     string
	schedLastTriggerDate string
	tickInterval         time.Duration

	// attempts/settings serialisation
	attemptMu sync.Mutex

	// generation hooks
	afterLLMCall func() // tests: called before persisting

	// TTS / audio
	ttsClient   TTSClient
	audioMu     sync.Mutex
	prefetchMu  sync.Mutex
	prefetching map[string]bool
	prefetchWg  sync.WaitGroup
}

// Option customises Service construction.
type Option func(*Service)

// WithClock overrides the clock (tests only).
func WithClock(fn func() time.Time) Option { return func(s *Service) { s.now = fn } }

// WithLLMFactory overrides how chat callers are built (tests only).
func WithLLMFactory(f LLMFactory) Option { return func(s *Service) { s.llmFactory = f } }

// WithTTSClient overrides the local-tts client (tests only). Passing nil
// disables local-tts and forces browser fallback.
func WithTTSClient(c TTSClient) Option { return func(s *Service) { s.ttsClient = c } }

// New loads settings/credentials from disk, recovers interrupted jobs and
// returns a ready Service.
func New(st *store.Store, opts ...Option) (*Service, error) {
	if st == nil {
		return nil, errors.New("store required")
	}
	tz := systemTimezone()
	s := &Service{
		store:        st,
		now:          func() time.Time { return time.Now() },
		llmFactory:   defaultLLMFactory,
		afterLLMCall: func() {},
		ttsClient:    newHostTTSClientFromEnv(),
		prefetching:  map[string]bool{},
	}
	for _, o := range opts {
		o(s)
	}
	cfg, ok, err := st.LoadSettings()
	if err != nil {
		return nil, err
	}
	if !ok {
		cfg = model.DefaultSettings(tz)
		cfg.Plan.Timezone = tz
		if err := st.SaveSettings(cfg); err != nil {
			return nil, err
		}
	}
	cfg = normalizeSettings(cfg, tz)
	s.settings = cfg
	key, err := st.LoadSecret()
	if err != nil {
		return nil, err
	}
	s.secret = key
	if err := s.recoverInterrupted(); err != nil {
		return nil, err
	}
	return s, nil
}

func defaultLLMFactory(cfg llm.Config, apiKey string) (ChatCaller, error) {
	c, err := llm.NewClient(cfg, apiKey)
	if err != nil {
		return nil, err
	}
	return &clientCaller{client: c}, nil
}

type clientCaller struct{ client *llm.Client }

func (c *clientCaller) Configured() bool { return c.client.Configured() }

func (c *clientCaller) Complete(ctx context.Context, messages []llm.Message, temperature float64) (CompletedCall, error) {
	content, latency, err := c.client.Complete(ctx, messages, temperature)
	return CompletedCall{Content: content, Latency: latency}, err
}

func systemTimezone() string {
	if tz := strings.TrimSpace(os.Getenv("TZ")); tz != "" {
		if _, err := time.LoadLocation(tz); err == nil {
			return tz
		}
	}
	return "UTC"
}

func normalizeSettings(cfg model.Settings, fallbackTZ string) model.Settings {
	def := model.DefaultSettings(fallbackTZ)
	if cfg.Plan.Time == "" {
		cfg.Plan.Time = def.Plan.Time
	}
	if cfg.Plan.Timezone == "" {
		cfg.Plan.Timezone = fallbackTZ
	}
	if cfg.Plan.Level != model.LevelA2 && cfg.Plan.Level != model.LevelB1 {
		cfg.Plan.Level = model.LevelA2
	}
	if !lexicon.IsValidPreset(cfg.Lex.Preset) {
		cfg.Lex.Preset = "standard"
	}
	if cfg.Lex.NewRatioMaxA2 == 0 {
		cfg.Lex.NewRatioMaxA2 = def.Lex.NewRatioMaxA2
	}
	if cfg.Lex.NewRatioMaxB1 == 0 {
		cfg.Lex.NewRatioMaxB1 = def.Lex.NewRatioMaxB1
	}
	if cfg.Endpoint.ChatModel == "" {
		cfg.Endpoint.ChatModel = def.Endpoint.ChatModel
	}
	if cfg.Endpoint.TimeoutSec <= 0 {
		cfg.Endpoint.TimeoutSec = def.Endpoint.TimeoutSec
	}
	if cfg.Endpoint.TimeoutSec > int(llm.SingleCallTimeout/time.Second) {
		cfg.Endpoint.TimeoutSec = int(llm.SingleCallTimeout / time.Second)
	}
	if cfg.Endpoint.MaxRetries < 0 {
		cfg.Endpoint.MaxRetries = 0
	}
	if cfg.Endpoint.MaxRetries > 2 {
		cfg.Endpoint.MaxRetries = 2
	}
	if cfg.Endpoint.TTSMode == "" {
		cfg.Endpoint.TTSMode = model.TTSModeAuto
	}
	if cfg.Endpoint.TTSMode != model.TTSModeAuto && cfg.Endpoint.TTSMode != model.TTSModeLocal && cfg.Endpoint.TTSMode != model.TTSModeBrowser {
		cfg.Endpoint.TTSMode = model.TTSModeAuto
	}
	if cfg.Endpoint.TTSSpeed <= 0 {
		cfg.Endpoint.TTSSpeed = 1.0
	}
	if cfg.Endpoint.TTSSpeed < 0.5 {
		cfg.Endpoint.TTSSpeed = 0.5
	}
	if cfg.Endpoint.TTSSpeed > 2.0 {
		cfg.Endpoint.TTSSpeed = 2.0
	}
	if cfg.Version == 0 {
		cfg.Version = 1
	}
	if cfg.Lex.KnownWords == nil {
		cfg.Lex.KnownWords = []string{}
	}
	if cfg.Lex.TargetWords == nil {
		cfg.Lex.TargetWords = []string{}
	}
	return cfg
}

// Settings returns a copy of the current settings (without the secret).
func (s *Service) Settings() model.Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings
}

// SecretMeta returns hasKey + masked tail.
func (s *Service) SecretMeta() (bool, string, string) {
	return s.store.SecretMeta()
}

// secretKey returns the in-memory credential.
func (s *Service) secretKey() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.secret
}

// SettingsView is the API representation of settings; the key is never included.
type SettingsView struct {
	Level           string           `json:"level"`
	Plan            model.PlanConfig `json:"plan"`
	Lex             model.LexConfig  `json:"lex"`
	Endpoint        EndpointView     `json:"endpoint"`
	Credential      CredentialView   `json:"credential"`
	LexMeta         LexMeta          `json:"lexMeta"`
	WordlistVersion string           `json:"wordlistVersion"`
	Presets         []string         `json:"presets"`
	Timezones       []string         `json:"timezones"`
}

// EndpointView never contains the credential.
type EndpointView struct {
	BaseURL      string  `json:"base_url"`
	ChatModel    string  `json:"chat_model"`
	TimeoutSec   int     `json:"timeout_sec"`
	MaxRetries   int     `json:"max_retries"`
	TTSMode      string  `json:"tts_mode"`
	TTSVoice     string  `json:"tts_voice,omitempty"`
	TTSSpeed     float64 `json:"tts_speed,omitempty"`
	TTSAvailable bool    `json:"tts_available"`
	TTSActive    string  `json:"tts_active"`
	Configured   bool    `json:"configured"`
}

// CredentialView exposes only presence and masked tail.
type CredentialView struct {
	HasKey     bool   `json:"hasKey"`
	MaskedTail string `json:"maskedTail"`
	UpdatedAt  string `json:"updatedAt,omitempty"`
}

// LexMeta documents the deterministic formula for the UI.
type LexMeta struct {
	Version  string `json:"version"`
	Formula  string `json:"formula"`
	Method   string `json:"method"`
	Wordlist string `json:"wordlist"`
}

// SettingsPayload is the PUT /api/settings request body. Pointer fields make
// partial updates unambiguous.
type SettingsPayload struct {
	Plan     *PlanPayload     `json:"plan"`
	Level    *string          `json:"level"`
	Lex      *LexPayload      `json:"lex"`
	Endpoint *EndpointPayload `json:"endpoint"`
}

// PlanPayload is the writable plan subset.
type PlanPayload struct {
	Enabled  *bool   `json:"enabled"`
	Time     *string `json:"time"`
	Timezone *string `json:"timezone"`
	Level    *string `json:"level"`
	CatchUp  *bool   `json:"catchUp"`
}

// LexPayload is the writable lexicon subset.
type LexPayload struct {
	Preset        *string  `json:"preset"`
	NewRatioMaxA2 *float64 `json:"newRatioMaxA2"`
	NewRatioMaxB1 *float64 `json:"newRatioMaxB1"`
	KnownWords    []string `json:"knownWords"`
	TargetWords   []string `json:"targetWords"`
}

// EndpointPayload is the writable endpoint subset.
type EndpointPayload struct {
	BaseURL    *string  `json:"base_url"`
	ChatModel  *string  `json:"chat_model"`
	TimeoutSec *int     `json:"timeout_sec"`
	MaxRetries *int     `json:"max_retries"`
	TTSMode    *string  `json:"tts_mode"`
	TTSVoice   *string  `json:"tts_voice"`
	TTSSpeed   *float64 `json:"tts_speed"`
}

// SettingsView builds the answer-free settings view.
func (s *Service) SettingsView() SettingsView {
	s.mu.Lock()
	cfg := s.settings
	s.mu.Unlock()
	hasKey, tail, updated := s.store.SecretMeta()
	return SettingsView{
		Level: cfg.Plan.Level,
		Plan:  cfg.Plan,
		Lex:   cfg.Lex,
		Endpoint: EndpointView{
			BaseURL:      cfg.Endpoint.BaseURL,
			ChatModel:    cfg.Endpoint.ChatModel,
			TimeoutSec:   cfg.Endpoint.TimeoutSec,
			MaxRetries:   cfg.Endpoint.MaxRetries,
			TTSMode:      cfg.Endpoint.TTSMode,
			TTSVoice:     cfg.Endpoint.TTSVoice,
			TTSSpeed:     cfg.Endpoint.TTSSpeed,
			TTSAvailable: s.ttsClient != nil && s.ttsClient.Available(),
			TTSActive:    s.effectiveTTSMode(),
			Configured:   cfg.Endpoint.BaseURL != "" && hasKey,
		},
		Credential: CredentialView{HasKey: hasKey, MaskedTail: tail, UpdatedAt: updated},
		LexMeta: LexMeta{
			Version:  lexicon.WordlistVersion,
			Formula:  "newRatio = 表外词元数 / 总词元数（小写分词+规则词形还原，服务端确定性计算，不采用模型自报数值）",
			Method:   "lex-v1",
			Wordlist: lexicon.WordlistVersion,
		},
		WordlistVersion: lexicon.WordlistVersion,
		Presets:         lexicon.Presets(),
		Timezones:       []string{"UTC", "Asia/Shanghai", "Asia/Tokyo", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Australia/Sydney"},
	}
}

// UpdateSettings validates and persists a partial settings update.
func (s *Service) UpdateSettings(p SettingsPayload) (SettingsView, error) {
	s.mu.Lock()
	cfg := s.settings
	oldBase := cfg.Endpoint.BaseURL
	s.mu.Unlock()

	if p.Level != nil && p.Plan == nil {
		v := *p.Level
		if v != model.LevelA2 && v != model.LevelB1 {
			return SettingsView{}, invalidf("level 仅支持 A2 或 B1")
		}
		cfg.Plan.Level = v
	}
	if p.Plan != nil {
		if p.Plan.Enabled != nil {
			cfg.Plan.Enabled = *p.Plan.Enabled
		}
		if p.Plan.CatchUp != nil {
			cfg.Plan.CatchUp = *p.Plan.CatchUp
		}
		if p.Plan.Time != nil {
			t := strings.TrimSpace(*p.Plan.Time)
			if !validClock(t) {
				return SettingsView{}, invalidf("time 必须为 HH:MM（24 小时制）")
			}
			cfg.Plan.Time = t
		}
		if p.Plan.Level != nil {
			v := strings.ToUpper(strings.TrimSpace(*p.Plan.Level))
			if v != model.LevelA2 && v != model.LevelB1 {
				return SettingsView{}, invalidf("level 仅支持 A2 或 B1")
			}
			cfg.Plan.Level = v
		}
		if p.Plan.Timezone != nil {
			tz := strings.TrimSpace(*p.Plan.Timezone)
			if tz == "" || len(tz) > 64 || strings.ContainsAny(tz, " \t\r\n") {
				return SettingsView{}, invalidf("timezone 不是有效的 IANA 时区名")
			}
			if _, err := time.LoadLocation(tz); err != nil {
				return SettingsView{}, invalidf("timezone 不是有效的 IANA 时区名")
			}
			cfg.Plan.Timezone = tz
		}
	}
	if p.Lex != nil {
		if p.Lex.Preset != nil {
			v := strings.TrimSpace(*p.Lex.Preset)
			if !lexicon.IsValidPreset(v) {
				return SettingsView{}, invalidf("preset 仅支持 standard 或 practical")
			}
			cfg.Lex.Preset = v
		}
		for _, pair := range []struct {
			name string
			val  *float64
			dst  *float64
		}{
			{"newRatioMaxA2", p.Lex.NewRatioMaxA2, &cfg.Lex.NewRatioMaxA2},
			{"newRatioMaxB1", p.Lex.NewRatioMaxB1, &cfg.Lex.NewRatioMaxB1},
		} {
			if pair.val == nil {
				continue
			}
			v := *pair.val
			if v < 0 || v > 0.30 {
				return SettingsView{}, invalidf("%s 必须在 0 到 0.30 之间", pair.name)
			}
			*pair.dst = v
		}
		if p.Lex.KnownWords != nil {
			words, err := cleanWordList(p.Lex.KnownWords)
			if err != nil {
				return SettingsView{}, err
			}
			cfg.Lex.KnownWords = words
		}
		if p.Lex.TargetWords != nil {
			words, err := cleanWordList(p.Lex.TargetWords)
			if err != nil {
				return SettingsView{}, err
			}
			cfg.Lex.TargetWords = words
		}
	}
	newBase := oldBase
	if p.Endpoint != nil {
		if p.Endpoint.BaseURL != nil {
			raw := strings.TrimSpace(*p.Endpoint.BaseURL)
			if raw == "" {
				cfg.Endpoint.BaseURL = ""
			} else {
				norm, err := llm.ValidateBaseURL(raw, false)
				if err != nil {
					return SettingsView{}, invalidf("base_url 无效：%s", err.Error())
				}
				cfg.Endpoint.BaseURL = norm
			}
		}
		if p.Endpoint.ChatModel != nil {
			m := strings.TrimSpace(*p.Endpoint.ChatModel)
			if m == "" || len(m) > 120 || strings.ContainsAny(m, "\r\n\t") {
				return SettingsView{}, invalidf("chat_model 不能为空且不超过 120 字符")
			}
			cfg.Endpoint.ChatModel = m
		}
		if p.Endpoint.TimeoutSec != nil {
			v := *p.Endpoint.TimeoutSec
			if v < 5 || v > int(llm.SingleCallTimeout/time.Second) {
				return SettingsView{}, invalidf("timeout_sec 必须在 5 到 45 之间")
			}
			cfg.Endpoint.TimeoutSec = v
		}
		if p.Endpoint.MaxRetries != nil {
			v := *p.Endpoint.MaxRetries
			if v < 0 || v > 2 {
				return SettingsView{}, invalidf("max_retries 必须在 0 到 2 之间")
			}
			cfg.Endpoint.MaxRetries = v
		}
		if p.Endpoint.TTSMode != nil {
			v := strings.TrimSpace(*p.Endpoint.TTSMode)
			if v != model.TTSModeBrowser && v != model.TTSModeLocal && v != model.TTSModeAuto {
				return SettingsView{}, invalidf("tts_mode 仅支持 auto / local-tts / browser-speech")
			}
			cfg.Endpoint.TTSMode = v
		}
		if p.Endpoint.TTSVoice != nil {
			v := strings.TrimSpace(*p.Endpoint.TTSVoice)
			if len(v) > 64 || strings.ContainsAny(v, "\r\n\t") {
				return SettingsView{}, invalidf("tts_voice 不能超过 64 字符且不能包含控制字符")
			}
			for _, r := range v {
				if !(r >= 'a' && r <= 'z') && !(r >= 'A' && r <= 'Z') && !(r >= '0' && r <= '9') && r != '_' && r != '-' && r != '.' {
					return SettingsView{}, invalidf("tts_voice 包含非法字符")
				}
			}
			cfg.Endpoint.TTSVoice = v
		}
		if p.Endpoint.TTSSpeed != nil {
			v := *p.Endpoint.TTSSpeed
			if v < 0.5 || v > 2.0 {
				return SettingsView{}, invalidf("tts_speed 必须在 0.5 到 2.0 之间")
			}
			cfg.Endpoint.TTSSpeed = v
		}
		newBase = cfg.Endpoint.BaseURL
	}
	if newBase != oldBase {
		// Changing the base URL unbinds the previous credential; it must be
		// re-entered explicitly.
		if err := s.store.SaveSecret(""); err != nil {
			return SettingsView{}, err
		}
		s.mu.Lock()
		s.secret = ""
		s.mu.Unlock()
	}
	if err := s.store.SaveSettings(cfg); err != nil {
		return SettingsView{}, err
	}
	s.mu.Lock()
	s.settings = cfg
	s.mu.Unlock()
	return s.SettingsView(), nil
}

func cleanWordList(in []string) ([]string, error) {
	if len(in) > 500 {
		return nil, invalidf("词表条目不能超过 500 个")
	}
	seen := map[string]struct{}{}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		items := strings.FieldsFunc(raw, func(r rune) bool {
			return r == ',' || r == '，' || r == '\n' || r == ';' || r == '；'
		})
		for _, item := range items {
			w := strings.ToLower(strings.TrimSpace(item))
			if w == "" {
				continue
			}
			if len(w) > 40 {
				return nil, invalidf("单词过长：%s", w)
			}
			for _, r := range w {
				if !(r >= 'a' && r <= 'z') && r != '\'' && r != '-' && r != ' ' {
					return nil, invalidf("单词包含非法字符：%s", w)
				}
			}
			if _, ok := seen[w]; ok {
				continue
			}
			seen[w] = struct{}{}
			out = append(out, w)
		}
	}
	return out, nil
}

func validClock(t string) bool {
	if len(t) != 5 || t[2] != ':' {
		return false
	}
	for _, i := range []int{0, 1, 3, 4} {
		if t[i] < '0' || t[i] > '9' {
			return false
		}
	}
	h := int(t[0]-'0')*10 + int(t[1]-'0')
	m := int(t[3]-'0')*10 + int(t[4]-'0')
	return h >= 0 && h <= 23 && m >= 0 && m <= 59
}

// SetCredential stores or clears the API key (0600). Returns masked meta.
func (s *Service) SetCredential(apiKey string) (CredentialView, error) {
	key := strings.TrimSpace(apiKey)
	if len(key) > 512 {
		return CredentialView{}, invalidf("apiKey 过长")
	}
	for _, r := range key {
		if r < 0x21 || r > 0x7e {
			return CredentialView{}, invalidf("apiKey 不能包含空白、控制字符或非 ASCII 字符")
		}
	}
	if err := s.store.SaveSecret(key); err != nil {
		return CredentialView{}, err
	}
	s.mu.Lock()
	s.secret = key
	s.mu.Unlock()
	has, tail, updated := s.store.SecretMeta()
	return CredentialView{HasKey: has, MaskedTail: tail, UpdatedAt: updated}, nil
}

// TestEndpoint probes the saved endpoint with the saved credential.
func (s *Service) TestEndpoint(ctx context.Context) map[string]any {
	s.mu.Lock()
	cfg := s.settings
	key := s.secret
	s.mu.Unlock()
	result := map[string]any{"chat": map[string]any{"ok": false}}
	if cfg.Endpoint.BaseURL == "" {
		result["chat"] = map[string]any{"ok": false, "error": "未配置端点 base_url"}
		return result
	}
	if key == "" {
		result["chat"] = map[string]any{"ok": false, "error": "未配置凭据 apiKey"}
		return result
	}
	caller, err := s.llmFactory(llm.Config{
		BaseURL:    cfg.Endpoint.BaseURL,
		ChatModel:  cfg.Endpoint.ChatModel,
		TimeoutSec: cfg.Endpoint.TimeoutSec,
		MaxRetries: 0,
	}, key)
	if err != nil {
		result["chat"] = map[string]any{"ok": false, "error": llm.SanitizeSummary(err.Error(), 160)}
		return result
	}
	start := s.now()
	_, err = completeWithBudget(ctx, caller, []llm.Message{
		{Role: "system", Content: "Reply with the single word: ok"},
		{Role: "user", Content: "ping"},
	}, 0)
	latency := s.now().Sub(start)
	if err != nil {
		result["chat"] = map[string]any{"ok": false, "latency_ms": latency.Milliseconds(), "error": llm.SanitizeSummary(err.Error(), 200)}
		return result
	}
	result["chat"] = map[string]any{"ok": true, "latency_ms": latency.Milliseconds()}
	return result
}

// rngSource is a tiny deterministic PRNG (xorshift64*) seeded from crypto/rand
// or a test-provided seed. It avoids global state so attempts are reproducible
// from their stored seed.
type rngSource struct{ state uint64 }

func newRNG(seed uint64) *rngSource {
	if seed == 0 {
		var b [8]byte
		if _, err := rand.Read(b[:]); err != nil {
			seed = uint64(time.Now().UnixNano())
		} else {
			seed = binary.LittleEndian.Uint64(b[:])
		}
		if seed == 0 {
			seed = 0x9e3779b97f4a7c15
		}
	}
	return &rngSource{state: seed}
}

func (r *rngSource) next() uint64 {
	x := r.state
	x ^= x >> 12
	x ^= x << 25
	x ^= x >> 27
	r.state = x
	return x * 0x2545F4914F6CDD1D
}

// Intn returns a value in [0, n).
func (r *rngSource) Intn(n int) int {
	if n <= 0 {
		return 0
	}
	return int(r.next() % uint64(n))
}

// ShuffleInts performs a Fisher-Yates shuffle in place.
func (r *rngSource) ShuffleInts(a []int) {
	for i := len(a) - 1; i > 0; i-- {
		j := r.Intn(i + 1)
		a[i], a[j] = a[j], a[i]
	}
}

// Now returns the service clock (overridable in tests).
func (s *Service) Now() time.Time { return s.now() }

// LogTail returns up to maxLines trailing sanitised log lines.
func (s *Service) LogTail(maxLines int) []string {
	if maxLines <= 0 || maxLines > 1000 {
		maxLines = 200
	}
	return s.store.ReadLogTail(maxLines)
}
