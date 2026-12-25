// Package model holds the persisted and wire-level data types of the
// local-tts plugin. All values are plain JSON-serialisable structs.
package model

import "time"

// Version is the plugin version returned by health and status endpoints.
const Version = "0.1.0"

// Supported backends. The default is always a local backend.
const (
	BackendPiper     = "piper"
	BackendKokoro    = "kokoro"
	BackendLocalOpen = "local-openai"
	BackendEdgeTTS   = "edge-tts"
	BackendOpenAI    = "openai-compatible"
	BackendAzure     = "azure"
)

// Backends lists every backend in display order.
func Backends() []string {
	return []string{BackendPiper, BackendKokoro, BackendLocalOpen, BackendEdgeTTS, BackendOpenAI, BackendAzure}
}

// IsBackend reports whether b is a known backend id.
func IsBackend(b string) bool {
	switch b {
	case BackendPiper, BackendKokoro, BackendLocalOpen, BackendEdgeTTS, BackendOpenAI, BackendAzure:
		return true
	}
	return false
}

// IsOnlineBackend reports whether b sends audio requests to an external
// (non-loopback) service and therefore requires explicit opt-in.
func IsOnlineBackend(b string) bool {
	return b == BackendOpenAI || b == BackendAzure || b == BackendEdgeTTS
}

// IsPaidBackend reports whether b may incur provider charges.
func IsPaidBackend(b string) bool {
	return b == BackendOpenAI || b == BackendAzure
}

// DefaultFallbackOrder is the local-only default auto-fallback priority.
func DefaultFallbackOrder() []string {
	return []string{BackendPiper, BackendKokoro, BackendLocalOpen}
}

// Credential providers.
const (
	ProviderOpenAI    = "openai"
	ProviderAzure     = "azure"
	ProviderLocalOpen = "local-openai"
)

// Providers lists credential provider ids.
func Providers() []string {
	return []string{ProviderOpenAI, ProviderAzure, ProviderLocalOpen}
}

// IsProvider reports whether p is a known credential provider id.
func IsProvider(p string) bool {
	switch p {
	case ProviderOpenAI, ProviderAzure, ProviderLocalOpen:
		return true
	}
	return false
}

// PiperConfig configures the local Piper CLI backend.
type PiperConfig struct {
	Binary       string `json:"binary"`
	ModelDir     string `json:"modelDir"`
	DefaultVoice string `json:"defaultVoice"`
	SpeakerID    int    `json:"speakerId"` // -1 = let Piper decide
}

// LocalOpenAIConfig configures a co-located OpenAI-compatible /audio/speech
// service (for example Kokoro-FastAPI). Loopback only.
type LocalOpenAIConfig struct {
	BaseURL      string `json:"baseUrl"`
	Model        string `json:"model"`
	DefaultVoice string `json:"defaultVoice"`
}

// OnlineOpenAIConfig configures a remote OpenAI-compatible /audio/speech API.
type OnlineOpenAIConfig struct {
	BaseURL      string `json:"baseUrl"`
	Model        string `json:"model"`
	DefaultVoice string `json:"defaultVoice"`
}

// AzureConfig configures the Azure Speech REST TTS endpoint.
type AzureConfig struct {
	Region       string `json:"region"`
	Endpoint     string `json:"endpoint"` // optional full override; empty => derive from region
	DefaultVoice string `json:"defaultVoice"`
}

// KokoroConfig configures the native local Kokoro ONNX backend. Synthesis runs
// in an on-demand python (kokoro-onnx) subprocess that exits after each clip
// so model memory is released.
type KokoroConfig struct {
	Python       string `json:"python"`
	ModelDir     string `json:"modelDir"`
	ModelID      string `json:"modelId"` // catalog entry id; empty => manual files
	ModelFile    string `json:"modelFile"`
	VoicesFile   string `json:"voicesFile"`
	DefaultVoice string `json:"defaultVoice"`
}

// EdgeTTSConfig configures the unofficial edge-tts CLI + ffmpeg backend. It is
// disabled by default and requires explicit online consent.
type EdgeTTSConfig struct {
	Binary        string `json:"binary"`
	FFmpeg        string `json:"ffmpeg"`
	DefaultVoice  string `json:"defaultVoice"`
	Enabled       bool   `json:"enabled"`
	AllowFallback bool   `json:"allowFallback"`
}

// Settings is persisted in {stateDir}/config.json (never contains secrets).
type Settings struct {
	Version         int                `json:"version"`
	Backend         string             `json:"backend"`
	OnlineEnabled   bool               `json:"onlineEnabled"`
	FallbackEnabled bool               `json:"fallbackEnabled"`
	FallbackOrder   []string           `json:"fallbackOrder"`
	MaxChars        int                `json:"maxChars"`
	TimeoutSec      int                `json:"timeoutSec"`
	MaxConcurrency  int                `json:"maxConcurrency"`
	CacheMaxMB      int                `json:"cacheMaxMB"`
	MaxDurationSec  int                `json:"maxDurationSec"`
	DefaultSpeed    float64            `json:"defaultSpeed"`
	Piper           PiperConfig        `json:"piper"`
	Kokoro          KokoroConfig       `json:"kokoro"`
	LocalOpenAI     LocalOpenAIConfig  `json:"localOpenAI"`
	EdgeTTS         EdgeTTSConfig      `json:"edgeTTS"`
	OnlineOpenAI    OnlineOpenAIConfig `json:"onlineOpenAI"`
	Azure           AzureConfig        `json:"azure"`
	UpdatedAt       time.Time          `json:"updatedAt"`
}

// DefaultSettings returns the documented default configuration: local Piper,
// online disabled, bounded text/time/concurrency/cache.
func DefaultSettings(stateDir string) Settings {
	return Settings{
		Version:         2,
		Backend:         BackendPiper,
		OnlineEnabled:   false,
		FallbackEnabled: true,
		FallbackOrder:   DefaultFallbackOrder(),
		MaxChars:        1200,
		TimeoutSec:      20,
		MaxConcurrency:  2,
		CacheMaxMB:      64,
		MaxDurationSec:  60,
		DefaultSpeed:    1.0,
		Piper: PiperConfig{
			Binary:       "piper",
			ModelDir:     stateDir + "/models",
			DefaultVoice: "",
			SpeakerID:    -1,
		},
		Kokoro: KokoroConfig{
			Python:       "python3",
			ModelDir:     stateDir + "/kokoro/models",
			ModelID:      "",
			ModelFile:    "kokoro-v1.0.onnx",
			VoicesFile:   "voices-v1.0.bin",
			DefaultVoice: "af_heart",
		},
		LocalOpenAI: LocalOpenAIConfig{
			BaseURL:      "http://127.0.0.1:8880/v1",
			Model:        "kokoro",
			DefaultVoice: "af_heart",
		},
		EdgeTTS: EdgeTTSConfig{
			Binary:       "edge-tts",
			FFmpeg:       "ffmpeg",
			DefaultVoice: "en-US-JennyNeural",
			Enabled:      false,
		},
		OnlineOpenAI: OnlineOpenAIConfig{
			BaseURL:      "https://api.openai.com/v1",
			Model:        "tts-1",
			DefaultVoice: "alloy",
		},
		Azure: AzureConfig{
			Region:       "",
			Endpoint:     "",
			DefaultVoice: "en-US-JennyNeural",
		},
	}
}

// SettingsPatch is a partial settings update; nil fields keep current values.
type SettingsPatch struct {
	Backend         *string            `json:"backend"`
	OnlineEnabled   *bool              `json:"onlineEnabled"`
	FallbackEnabled *bool              `json:"fallbackEnabled"`
	FallbackOrder   *[]string          `json:"fallbackOrder"`
	MaxChars        *int               `json:"maxChars"`
	TimeoutSec      *int               `json:"timeoutSec"`
	MaxConcurrency  *int               `json:"maxConcurrency"`
	CacheMaxMB      *int               `json:"cacheMaxMB"`
	MaxDurationSec  *int               `json:"maxDurationSec"`
	DefaultSpeed    *float64           `json:"defaultSpeed"`
	Piper           *PiperPatch        `json:"piper"`
	Kokoro          *KokoroPatch       `json:"kokoro"`
	LocalOpenAI     *LocalOpenAIPatch  `json:"localOpenAI"`
	EdgeTTS         *EdgeTTSPatch      `json:"edgeTTS"`
	OnlineOpenAI    *OnlineOpenAIPatch `json:"onlineOpenAI"`
	Azure           *AzurePatch        `json:"azure"`
}

// PiperPatch partially updates PiperConfig.
type PiperPatch struct {
	Binary       *string `json:"binary"`
	ModelDir     *string `json:"modelDir"`
	DefaultVoice *string `json:"defaultVoice"`
	SpeakerID    *int    `json:"speakerId"`
}

// KokoroPatch partially updates KokoroConfig.
type KokoroPatch struct {
	Python       *string `json:"python"`
	ModelDir     *string `json:"modelDir"`
	ModelID      *string `json:"modelId"`
	ModelFile    *string `json:"modelFile"`
	VoicesFile   *string `json:"voicesFile"`
	DefaultVoice *string `json:"defaultVoice"`
}

// EdgeTTSPatch partially updates EdgeTTSConfig.
type EdgeTTSPatch struct {
	Binary        *string `json:"binary"`
	FFmpeg        *string `json:"ffmpeg"`
	DefaultVoice  *string `json:"defaultVoice"`
	Enabled       *bool   `json:"enabled"`
	AllowFallback *bool   `json:"allowFallback"`
}

// LocalOpenAIPatch partially updates LocalOpenAIConfig.
type LocalOpenAIPatch struct {
	BaseURL      *string `json:"baseUrl"`
	Model        *string `json:"model"`
	DefaultVoice *string `json:"defaultVoice"`
}

// OnlineOpenAIPatch partially updates OnlineOpenAIConfig.
type OnlineOpenAIPatch struct {
	BaseURL      *string `json:"baseUrl"`
	Model        *string `json:"model"`
	DefaultVoice *string `json:"defaultVoice"`
}

// AzurePatch partially updates AzureConfig.
type AzurePatch struct {
	Region       *string `json:"region"`
	Endpoint     *string `json:"endpoint"`
	DefaultVoice *string `json:"defaultVoice"`
}

// Secrets is persisted in {stateDir}/secrets.json with mode 0600. It is the
// only place upstream credentials are ever stored or read by this plugin.
type Secrets struct {
	OpenAIKey      string    `json:"openai_key"`
	AzureKey       string    `json:"azure_key"`
	LocalOpenAIKey string    `json:"local_openai_key"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// CredentialView is the masked representation returned by the API.
type CredentialView struct {
	Provider   string `json:"provider"`
	HasKey     bool   `json:"hasKey"`
	MaskedTail string `json:"maskedTail"`
}

// CredentialStatus maps provider id to its masked view.
type CredentialStatus map[string]CredentialView

// Voice describes one selectable voice.
type Voice struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Lang   string `json:"lang"`
	Source string `json:"source"`
}

// VoicesResponse is returned by GET /api/voices.
type VoicesResponse struct {
	ActiveBackend string             `json:"activeBackend"`
	DefaultVoice  string             `json:"defaultVoice"`
	DefaultSpeed  float64            `json:"defaultSpeed"`
	Voices        []Voice            `json:"voices"`
	ByBackend     map[string][]Voice `json:"byBackend"`
	Backends      []string           `json:"backends"`
	OnlineEnabled bool               `json:"onlineEnabled"`
}

// SynthesizeRequest is the request body for /api/synthesize and /api/preview.
type SynthesizeRequest struct {
	Text        string  `json:"text"`
	Voice       string  `json:"voice"`
	Speed       float64 `json:"speed"`
	Backend     string  `json:"backend"`
	Format      string  `json:"format"`
	IncludeData bool    `json:"includeData,omitempty"`
	NoFallback  bool    `json:"noFallback,omitempty"`
}

// MaxInlineBase64RawBytes caps the raw audio embedded as dataBase64 when
// IncludeData is true, keeping the JSON envelope under the host broker's
// 256 KiB response limit.
const MaxInlineBase64RawBytes = 180 * 1024

// MaxAudioChunkBytes caps one chunk returned by GET /api/audio/{id}/chunk.
// 96 KiB raw becomes ~128 KiB base64, leaving ample headroom under the host
// broker's 256 KiB response limit for long multi-megabyte WAV files.
const MaxAudioChunkBytes = 96 * 1024

// AudioChunk is the JSON envelope returned by the chunked audio reader used
// by trusted plugin callers that cannot receive large binary bodies through
// the host broker's JSON envelope.
type AudioChunk struct {
	AudioID    string `json:"audioId"`
	Offset     int    `json:"offset"`
	Length     int    `json:"length"`
	TotalBytes int64  `json:"totalBytes"`
	SHA256     string `json:"sha256,omitempty"`
	EOF        bool   `json:"eof"`
	DataBase64 string `json:"dataBase64"`
}

// SynthesisMeta is returned after a successful synthesis.
type SynthesisMeta struct {
	AudioID      string  `json:"audioId"`
	URL          string  `json:"url"`
	APIPath      string  `json:"apiPath"`
	Backend      string  `json:"backend"`
	Voice        string  `json:"voice"`
	Speed        float64 `json:"speed"`
	Format       string  `json:"format"`
	Bytes        int64   `json:"bytes"`
	DurationMs   int64   `json:"durationMs"`
	Cached       bool    `json:"cached"`
	SHA256       string  `json:"sha256"`
	Chars        int     `json:"chars"`
	DataBase64   string  `json:"dataBase64,omitempty"`
	InlineNote   string  `json:"inlineNote,omitempty"`
	FallbackFrom string  `json:"fallbackFrom,omitempty"`
}

// CacheStats describes the audio cache state.
type CacheStats struct {
	Entries    int   `json:"entries"`
	Bytes      int64 `json:"bytes"`
	MaxBytes   int64 `json:"maxBytes"`
	MaxEntries int   `json:"maxEntries"`
}

// BackendStatus describes one backend's readiness.
type BackendStatus struct {
	Name        string `json:"name"`
	Available   bool   `json:"available"`
	Configured  bool   `json:"configured"`
	Online      bool   `json:"online"`
	Paid        bool   `json:"paid,omitempty"`
	Detail      string `json:"detail"`
	VoiceCount  int    `json:"voiceCount"`
	Running     bool   `json:"running,omitempty"`
	MemoryBytes int64  `json:"memoryBytes,omitempty"`
}

// Status is returned by GET /api/status and embedded in /api/health.
type Status struct {
	OK              bool                     `json:"ok"`
	Version         string                   `json:"version"`
	ActiveBackend   string                   `json:"activeBackend"`
	OnlineEnabled   bool                     `json:"onlineEnabled"`
	FallbackEnabled bool                     `json:"fallbackEnabled"`
	FallbackOrder   []string                 `json:"fallbackOrder"`
	Backends        map[string]BackendStatus `json:"backends"`
	Cache           CacheStats               `json:"cache"`
	InFlight        int                      `json:"inFlight"`
	MaxConcurrency  int                      `json:"maxConcurrency"`
	MaxChars        int                      `json:"maxChars"`
	TimeoutSec      int                      `json:"timeoutSec"`
	MaxDurationSec  int                      `json:"maxDurationSec"`
	DefaultSpeed    float64                  `json:"defaultSpeed"`
	Time            string                   `json:"time"`
}

// ErrorResponse is the uniform API error body.
type ErrorResponse struct {
	Error string `json:"error"`
	Code  string `json:"code"`
}

// Typed errors mapped to HTTP status codes by the server.
type ValidationError struct{ Message string }

func (e *ValidationError) Error() string { return e.Message }

type TooLongError struct{ Message string }

func (e *TooLongError) Error() string { return e.Message }

type OnlineDisabledError struct{ Message string }

func (e *OnlineDisabledError) Error() string { return e.Message }

type NotConfiguredError struct{ Message string }

func (e *NotConfiguredError) Error() string { return e.Message }

type BusyError struct{ Message string }

func (e *BusyError) Error() string { return e.Message }

type TimeoutError struct{ Message string }

func (e *TimeoutError) Error() string { return e.Message }

type InvalidAudioError struct{ Message string }

func (e *InvalidAudioError) Error() string { return e.Message }

type UpstreamError struct {
	StatusCode int
	Summary    string
}

func (e *UpstreamError) Error() string { return e.Summary }

type BackendError struct{ Message string }

func (e *BackendError) Error() string { return e.Message }

type NotFoundError struct{ Message string }

func (e *NotFoundError) Error() string { return e.Message }

// Model management wire types.

// ModelFileSpec is one downloadable file of a trusted catalog entry.
type ModelFileSpec struct {
	Name   string `json:"name"`
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// CatalogEntry is one model/voice bundle in an engine's trusted catalog.
type CatalogEntry struct {
	ID      string          `json:"id"`
	Version string          `json:"version"`
	Source  string          `json:"source"`
	License string          `json:"license,omitempty"`
	Files   []ModelFileSpec `json:"files"`
}

// Catalog is the admin-provided trusted model catalog file.
type Catalog struct {
	Version int            `json:"version"`
	Engine  string         `json:"engine"`
	Entries []CatalogEntry `json:"entries"`
}

// ModelInfo is returned by the model management API.
type ModelInfo struct {
	Engine      string          `json:"engine"`
	ID          string          `json:"id"`
	Version     string          `json:"version"`
	Source      string          `json:"source"`
	License     string          `json:"license,omitempty"`
	Files       []ModelFileSpec `json:"files"`
	Installed   bool            `json:"installed"`
	Enabled     bool            `json:"enabled"`
	Active      bool            `json:"active"`
	SizeBytes   int64           `json:"sizeBytes"`
	MemoryBytes int64           `json:"memoryBytes,omitempty"`
	Running     bool            `json:"running,omitempty"`
	Status      string          `json:"status"`
	Detail      string          `json:"detail,omitempty"`
	CatalogPath string          `json:"catalogPath,omitempty"`
}

// ModelListResponse is returned by GET /api/models.
type ModelListResponse struct {
	Engines         []string               `json:"engines"`
	Models          map[string][]ModelInfo `json:"models"`
	TotalBytes      int64                  `json:"totalBytes"`
	StorageMaxBytes int64                  `json:"storageMaxBytes"`
	Catalogs        map[string]string      `json:"catalogs"`
	Download        *DownloadProgress      `json:"download,omitempty"`
}

// EngineState tracks which catalog entries are enabled per engine.
type EngineState struct {
	Configured bool     `json:"configured"`
	Enabled    []string `json:"enabled"`
}

// ModelState is persisted in {stateDir}/models_state.json (0600).
type ModelState struct {
	Version int                    `json:"version"`
	Engines map[string]EngineState `json:"engines"`
}

// DownloadProgress describes the current (single) trusted-catalog model
// download so the console can render progress without blocking the API.
type DownloadProgress struct {
	Engine     string `json:"engine"`
	ID         string `json:"id"`
	State      string `json:"state"` // idle | downloading | verifying | done | error
	BytesDone  int64  `json:"bytesDone"`
	TotalBytes int64  `json:"totalBytes"`
	Percent    int    `json:"percent"`
	Error      string `json:"error,omitempty"`
	UpdatedAt  string `json:"updatedAt,omitempty"`
}
