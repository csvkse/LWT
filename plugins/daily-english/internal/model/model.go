// Package model holds the persisted and wire-level data types of the
// daily-english plugin. All values here are plain JSON-serialisable structs.
package model

import "time"

// Supported proficiency levels. Anything else is rejected at the API edge.
const (
	LevelA2 = "A2"
	LevelB1 = "B1"
)

// Question types supported by the server-side grader.
const (
	TypeListeningMCQ = "listening_mcq"
	TypeCloze        = "cloze"
	TypeReadingMCQ   = "reading_mcq"
	TypeReadingShort = "reading_short"
)

// Day lifecycle states.
const (
	StatusPending    = "pending"
	StatusGenerating = "generating"
	StatusReady      = "ready"
	StatusFailed     = "failed"
)

// Generation sources.
const (
	SourceLLM      = "llm"
	SourceTemplate = "template"
)

// TTS / media modes. local-tts is preferred when the host interop gateway is
// configured; browser-speech remains the fallback and explicit option.
const (
	TTSModeBrowser  = "browser-speech"
	TTSModeLocal    = "local-tts"
	TTSModeAuto     = "auto"
	AudioStatusNone = "none"
)

// Per-item audio statuses persisted in DayArtifact.Media.Audio.Items.
const (
	AudioItemNone     = "none"
	AudioItemPending  = "pending"
	AudioItemReady    = "ready"
	AudioItemFailed   = "failed"
	AudioItemFallback = "fallback"
)

// Playback statuses persisted per attempt and listening question.
const (
	PlaybackUnplayed = "unplayed"
	PlaybackPlaying  = "playing"
	PlaybackPlayed   = "played"
	PlaybackFailed   = "failed"
)

// Audio source keys.
const (
	AudioKeyPassage = "passage"
)

// PlanConfig controls the optional in-process daily scheduler.
type PlanConfig struct {
	Enabled  bool   `json:"enabled"`
	Time     string `json:"time"`     // HH:MM, 24h local to Timezone
	Timezone string `json:"timezone"` // IANA name, e.g. "Asia/Shanghai" or "UTC"
	Level    string `json:"level"`    // A2 | B1
	CatchUp  bool   `json:"catchUp"`  // generate once on startup if today's slot passed
}

// LexConfig controls the deterministic new-word ratio calculation and word lists.
type LexConfig struct {
	Preset        string   `json:"preset"`        // "standard" | "practical"
	NewRatioMaxA2 float64  `json:"newRatioMaxA2"` // 0..0.30
	NewRatioMaxB1 float64  `json:"newRatioMaxB1"` // 0..0.30
	KnownWords    []string `json:"knownWords"`    // extra words the learner already knows
	TargetWords   []string `json:"targetWords"`   // words the learner wants to meet
}

// MaxForLevel returns the configured new-token ratio ceiling for a level.
func (l LexConfig) MaxForLevel(level string) float64 {
	if level == LevelB1 {
		return l.NewRatioMaxB1
	}
	return l.NewRatioMaxA2
}

// EndpointConfig describes the single external dependency (chat/completions)
// plus additive TTS preferences. local-tts is reached through the host plugin
// interop gateway using platform-injected environment variables, never stored
// credentials.
type EndpointConfig struct {
	BaseURL    string  `json:"base_url"` // https origin (+ optional path prefix), never carries credentials
	ChatModel  string  `json:"chat_model"`
	TimeoutSec int     `json:"timeout_sec"`
	MaxRetries int     `json:"max_retries"`
	TTSMode    string  `json:"tts_mode"` // auto | local-tts | browser-speech
	TTSVoice   string  `json:"tts_voice,omitempty"`
	TTSSpeed   float64 `json:"tts_speed,omitempty"`
}

// Settings is persisted in {stateDir}/config.json.
type Settings struct {
	Version   int            `json:"version"`
	Plan      PlanConfig     `json:"plan"`
	Lex       LexConfig      `json:"lex"`
	Endpoint  EndpointConfig `json:"endpoint"`
	UpdatedAt time.Time      `json:"updatedAt"`
}

// DefaultSettings returns the documented default configuration.
func DefaultSettings(tz string) Settings {
	if tz == "" {
		tz = "UTC"
	}
	return Settings{
		Version: 1,
		Plan: PlanConfig{
			Enabled:  false,
			Time:     "07:30",
			Timezone: tz,
			Level:    LevelA2,
			CatchUp:  true,
		},
		Lex: LexConfig{
			Preset:        "standard",
			NewRatioMaxA2: 0.08,
			NewRatioMaxB1: 0.12,
			KnownWords:    []string{},
			TargetWords:   []string{},
		},
		Endpoint: EndpointConfig{
			BaseURL:    "",
			ChatModel:  "gpt-4o-mini",
			TimeoutSec: 45,
			MaxRetries: 1,
			TTSMode:    TTSModeAuto,
			TTSVoice:   "",
			TTSSpeed:   1.0,
		},
	}
}

// Paragraph is one block of the reading passage.
type Paragraph struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// VocabItem is one vocabulary entry surfaced with the passage.
type VocabItem struct {
	Word       string `json:"word"`
	Lemma      string `json:"lemma"`
	Definition string `json:"definition"`
	Phonetic   string `json:"phonetic,omitempty"`
	Target     bool   `json:"target"`
}

// Option is one choice of a multiple-choice question.
type Option struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// ClozeBlank is public metadata for one blank; the answer never appears here.
type ClozeBlank struct {
	ID   string `json:"id"`
	Hint string `json:"hint"`
}

// Question is the public, answer-free view of a question.
type Question struct {
	ID      string       `json:"id"`
	Type    string       `json:"type"`
	Text    string       `json:"text"`
	Options []Option     `json:"options,omitempty"`
	Blanks  []ClozeBlank `json:"blanks,omitempty"`
	Bank    []string     `json:"bank,omitempty"`
}

// LexStats is computed server-side with method lex-v1.
type LexStats struct {
	Tokens         int      `json:"tokens"`
	Unique         int      `json:"unique"`
	NewTokens      int      `json:"newTokens"`
	UniqueNew      int      `json:"uniqueNew"`
	NewRatio       float64  `json:"newRatio"`
	UniqueNewRatio float64  `json:"uniqueNewRatio"`
	TargetHits     []string `json:"targetHits"`
	Method         string   `json:"method"`
	Wordlist       string   `json:"wordlist"`
	Preset         string   `json:"preset"`
	Level          string   `json:"level"`
}

// AudioItem describes one synthesized audio asset (passage or listening qid).
type AudioItem struct {
	Status      string     `json:"status"`
	Mode        string     `json:"mode"`
	Reason      string     `json:"reason,omitempty"`
	Bytes       int64      `json:"bytes,omitempty"`
	DurationMs  int64      `json:"durationMs,omitempty"`
	Voice       string     `json:"voice,omitempty"`
	Backend     string     `json:"backend,omitempty"`
	AudioID     string     `json:"audioId,omitempty"`
	SHA256      string     `json:"sha256,omitempty"`
	TextHash    string     `json:"textHash,omitempty"`
	Segments    int        `json:"segments,omitempty"`
	GeneratedAt *time.Time `json:"generatedAt,omitempty"`
	URL         string     `json:"url,omitempty"`
}

// AudioInfo describes listening media: overall status plus per-item assets.
type AudioInfo struct {
	Status  string               `json:"status"`
	Mode    string               `json:"mode"`
	Reason  string               `json:"reason,omitempty"`
	Items   map[string]AudioItem `json:"items,omitempty"`
	Voice   string               `json:"voice,omitempty"`
	Backend string               `json:"backend,omitempty"`
}

// SynthesisMeta mirrors the local-tts synthesis response contract.
type SynthesisMeta struct {
	AudioID    string  `json:"audioId"`
	URL        string  `json:"url"`
	APIPath    string  `json:"apiPath"`
	Backend    string  `json:"backend"`
	Voice      string  `json:"voice"`
	Speed      float64 `json:"speed"`
	Format     string  `json:"format"`
	Bytes      int64   `json:"bytes"`
	DurationMs int64   `json:"durationMs"`
	Cached     bool    `json:"cached"`
	SHA256     string  `json:"sha256"`
	Chars      int     `json:"chars"`
	DataBase64 string  `json:"dataBase64,omitempty"`
	InlineNote string  `json:"inlineNote,omitempty"`
}

// Media wraps audio metadata.
type Media struct {
	Audio AudioInfo `json:"audio"`
}

// Quality carries non-blocking generation warnings.
type Quality struct {
	Warnings []string `json:"warnings"`
}

// GeneratedBy describes how the day content was produced.
type GeneratedBy struct {
	Source         string `json:"source"`
	Model          string `json:"model,omitempty"`
	LatencyMs      int64  `json:"latencyMs"`
	Attempts       int    `json:"attempts"`
	FallbackReason string `json:"fallbackReason,omitempty"`
}

// DayArtifact is persisted at {stateDir}/days/YYYY-MM-DD.json and is the public view.
type DayArtifact struct {
	ArtifactV   int         `json:"artifact_v"`
	ID          string      `json:"id"`
	Date        string      `json:"date"`
	Level       string      `json:"level"`
	Topic       string      `json:"topic"`
	Title       string      `json:"title"`
	Passage     []Paragraph `json:"passage"`
	Vocab       []VocabItem `json:"vocab"`
	Lex         LexStats    `json:"lex"`
	Media       Media       `json:"media"`
	Questions   []Question  `json:"questions"`
	Quality     Quality     `json:"quality"`
	Status      string      `json:"status"`
	Error       string      `json:"error,omitempty"`
	GeneratedBy GeneratedBy `json:"generatedBy"`
	JobID       string      `json:"jobId,omitempty"`
	CreatedAt   time.Time   `json:"createdAt"`
	UpdatedAt   time.Time   `json:"updatedAt"`
	DeletedAt   *time.Time  `json:"deletedAt,omitempty"`
}

// PrivateBlank is the answer-side view of one cloze blank.
type PrivateBlank struct {
	ID     string   `json:"id"`
	Answer string   `json:"answer"`
	Accept []string `json:"accept,omitempty"`
}

// PrivateAnswer is persisted at {stateDir}/answers/YYYY-MM-DD.private.json and never served.
type PrivateAnswer struct {
	QID         string         `json:"qid"`
	Type        string         `json:"type"`
	AnswerIndex *int           `json:"answerIndex,omitempty"`
	Blanks      []PrivateBlank `json:"blanks,omitempty"`
	Keywords    []string       `json:"keywords,omitempty"`
	MinKeywords int            `json:"minKeywords,omitempty"`
	MinLen      int            `json:"minLen,omitempty"`
	MaxLen      int            `json:"maxLen,omitempty"`
	Explain     string         `json:"explain,omitempty"`
}

// AnswersFile is the private answer sheet for a day.
type AnswersFile struct {
	ArtifactV int                      `json:"artifact_v"`
	DayID     string                   `json:"dayId"`
	Answers   map[string]PrivateAnswer `json:"answers"`
}

// PlaybackState is the server-persisted playback outcome for one listening
// question of an attempt. Played is only set true after the browser reports
// that audio actually started/succeeded; failures never erase a success.
type PlaybackState struct {
	Played bool       `json:"played"`
	Status string     `json:"status"`
	Method string     `json:"method,omitempty"` // local-tts | browser-speech
	Reason string     `json:"reason,omitempty"`
	At     *time.Time `json:"at,omitempty"`
}

// Attempt is one test attempt snapshot (private, stored under attempts/).
type Attempt struct {
	ArtifactV     int                      `json:"artifact_v"`
	ID            string                   `json:"id"`
	DayID         string                   `json:"dayId"`
	Date          string                   `json:"date"`
	Retest        bool                     `json:"retest"`
	Shuffle       bool                     `json:"shuffle"`
	HidePrevious  bool                     `json:"hidePrevious"`
	QuestionOrder []string                 `json:"questionOrder"`
	OptionOrders  map[string][]int         `json:"optionOrders,omitempty"`
	BankOrders    map[string][]int         `json:"bankOrders,omitempty"`
	Submitted     bool                     `json:"submitted"`
	Answers       map[string]any           `json:"answers,omitempty"`
	PayloadHash   string                   `json:"payloadHash,omitempty"`
	Result        *AttemptResult           `json:"result,omitempty"`
	Playback      map[string]PlaybackState `json:"playback,omitempty"`
	PlaybackKnown bool                     `json:"playbackKnown,omitempty"`
	StartedAt     time.Time                `json:"startedAt"`
	SubmittedAt   *time.Time               `json:"submittedAt,omitempty"`
	ElapsedMs     int64                    `json:"elapsedMs,omitempty"`
}

// AttemptResult is the graded outcome of a submitted attempt.
type AttemptResult struct {
	Earned            float64      `json:"earned"`
	MaxScore          float64      `json:"maxScore"`
	Percent           float64      `json:"percent"`
	TotalQuestions    int          `json:"totalQuestions,omitempty"`
	CountedQuestions  int          `json:"countedQuestions,omitempty"`
	CompletionPercent float64      `json:"completionPercent,omitempty"`
	PlaybackKnown     bool         `json:"playbackKnown"`
	ExcludedListening int          `json:"excludedListening,omitempty"`
	Items             []ItemResult `json:"items"`
	NeedsReview       bool         `json:"needsReview,omitempty"`
}

// ItemResult is the per-question grade revealed only after submission.
type ItemResult struct {
	QID            string     `json:"qid"`
	Type           string     `json:"type"`
	Correct        bool       `json:"correct"`
	Earned         float64    `json:"earned"`
	MaxScore       float64    `json:"maxScore"`
	Counted        bool       `json:"counted"`
	Played         *bool      `json:"played,omitempty"`
	ExcludedReason string     `json:"excludedReason,omitempty"`
	CorrectIndex   *int       `json:"correctIndex,omitempty"`
	CorrectOption  string     `json:"correctOption,omitempty"`
	CorrectBlanks  []string   `json:"correctBlanks,omitempty"`
	Accepted       [][]string `json:"accepted,omitempty"`
	Variants       [][]string `json:"variants,omitempty"`
	Keywords       []string   `json:"keywords,omitempty"`
	Explanation    string     `json:"explanation,omitempty"`
	NeedsReview    bool       `json:"needsReview,omitempty"`
	Feedback       string     `json:"feedback,omitempty"`
}

// AttemptsFile is persisted at {stateDir}/attempts/YYYY-MM-DD.json.
type AttemptsFile struct {
	ArtifactV int       `json:"artifact_v"`
	DayID     string    `json:"dayId"`
	Date      string    `json:"date"`
	Attempts  []Attempt `json:"attempts"`
}

// AttemptSummary is the per-day score summary embedded in list/detail responses.
type AttemptSummary struct {
	Best              float64 `json:"best"`
	BestId            string  `json:"bestId,omitempty"`
	Count             int     `json:"count"`
	Last              float64 `json:"last"`
	LastId            string  `json:"lastId,omitempty"`
	MaxScore          float64 `json:"maxScore"`
	LastCompletion    float64 `json:"lastCompletion,omitempty"`
	PlaybackKnown     bool    `json:"playbackKnown,omitempty"`
	ExcludedListening int     `json:"excludedListening,omitempty"`
}

// DaySummary is one entry of GET /api/days.
type DaySummary struct {
	Date      string          `json:"date"`
	Level     string          `json:"level"`
	Status    string          `json:"status"`
	Title     string          `json:"title,omitempty"`
	Topic     string          `json:"topic,omitempty"`
	NewRatio  float64         `json:"newTokenRatio"`
	Source    string          `json:"source,omitempty"`
	Warnings  []string        `json:"warnings,omitempty"`
	Attempt   *AttemptSummary `json:"attempt"`
	JobID     string          `json:"jobId,omitempty"`
	Error     string          `json:"error,omitempty"`
	Deleted   bool            `json:"deleted,omitempty"`
	UpdatedAt time.Time       `json:"updatedAt"`
}

// PublicAttempt is the answer-free view of an attempt returned to the browser.
type PublicAttempt struct {
	AttemptID     string                   `json:"attemptId"`
	DayID         string                   `json:"dayId"`
	Date          string                   `json:"date"`
	Retest        bool                     `json:"retest"`
	Shuffle       bool                     `json:"shuffle"`
	HidePrevious  bool                     `json:"hidePrevious"`
	Submitted     bool                     `json:"submitted"`
	QuestionOrder []string                 `json:"questionOrder,omitempty"`
	Questions     []Question               `json:"questions,omitempty"`
	Playback      map[string]PlaybackState `json:"playback,omitempty"`
	PlaybackKnown bool                     `json:"playbackKnown"`
	StartedAt     time.Time                `json:"startedAt"`
	SubmittedAt   *time.Time               `json:"submittedAt,omitempty"`
	Result        *AttemptResult           `json:"result,omitempty"`
}

// DayView is the response of GET /api/days/{date}.
type DayView struct {
	Day           *DayArtifact    `json:"day"`
	Attempt       *AttemptSummary `json:"attempt"`
	ActiveAttempt *PublicAttempt  `json:"activeAttempt,omitempty"`
	JobStatus     string          `json:"jobStatus"`
}

// HistoryAttempt is the score-only view from GET /api/days/{date}/attempts.
type HistoryAttempt struct {
	ID            string                   `json:"id"`
	Retest        bool                     `json:"retest"`
	Submitted     bool                     `json:"submitted"`
	Playback      map[string]PlaybackState `json:"playback,omitempty"`
	PlaybackKnown bool                     `json:"playbackKnown"`
	StartedAt     time.Time                `json:"startedAt"`
	SubmittedAt   *time.Time               `json:"submittedAt,omitempty"`
	ElapsedMs     int64                    `json:"elapsedMs,omitempty"`
	Result        *AttemptResult           `json:"result,omitempty"`
}

// JobRecord is persisted in jobs.json for observability.
type JobRecord struct {
	ID         string     `json:"id"`
	Date       string     `json:"date"`
	Source     string     `json:"source"`
	Status     string     `json:"status"`
	Error      string     `json:"error,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
}

// StatusError is the JSON error envelope.
type ErrorResponse struct {
	Error string `json:"error"`
	Code  string `json:"code,omitempty"`
	Busy  bool   `json:"busy,omitempty"`
	Day   string `json:"day,omitempty"`
}
