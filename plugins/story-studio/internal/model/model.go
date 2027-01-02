package model

import "time"

// Settings stores non-secret runtime configuration.
type Settings struct {
	BaseURL                    string     `json:"base_url"`
	Model                      string     `json:"model"`
	FallbackBaseURL            string     `json:"fallback_base_url,omitempty"`
	FallbackModel              string     `json:"fallback_model,omitempty"`
	DetectSoftRefusal          bool       `json:"detect_soft_refusal"`
	Temperature                float64    `json:"temperature"`
	TopP                       float64    `json:"top_p"`
	MinP                       float64    `json:"min_p,omitempty"`
	RepetitionPenalty          float64    `json:"repetition_penalty,omitempty"`
	MaxOutputTokens            int        `json:"max_output_tokens"`
	ContextWindow              int        `json:"context_window"`
	SummaryTrigger             int        `json:"summary_trigger_turns"`
	AgentCompactThreshold      float64    `json:"agent_compact_threshold,omitempty"`
	AgentCompactTargetRatio    float64    `json:"agent_compact_target_ratio,omitempty"`
	AgentKeepRecentTurns       int        `json:"agent_keep_recent_turns,omitempty"`
	AgentMaxToolSteps          int        `json:"agent_max_tool_steps,omitempty"`
	AgentToolBudgetChars       int        `json:"agent_tool_budget_chars,omitempty"`
	AgentMaxUploadMB           int        `json:"agent_max_upload_mb,omitempty"`
	AgentAutoCompact           *bool      `json:"agent_auto_compact,omitempty"`
	AgentQueuePauseOnChangeSet *bool      `json:"agent_queue_pause_on_changeset,omitempty"`
	DefaultPersona             string     `json:"default_persona"`
	DefaultRPLength            string     `json:"default_rp_length,omitempty"`
	DefaultNovelWords          int        `json:"default_novel_words,omitempty"`
	CustomSystemPrompt         string     `json:"custom_system_prompt,omitempty"`
	PostHistoryInstruction     string     `json:"post_history_instruction,omitempty"`
	TTSEnabled                 bool       `json:"tts_enabled"`
	TTSVoice                   string     `json:"tts_voice"`
	TTSSpeed                   float64    `json:"tts_speed"`
	RAG                        *RAGConfig `json:"rag,omitempty"`
	HasAPIKey                  bool       `json:"has_api_key,omitempty"`
	HasFallbackAPIKey          bool       `json:"has_fallback_api_key,omitempty"`
	UpdatedAt                  time.Time  `json:"updated_at"`
}

// RAGConfig stores ReferenceRAG cross-plugin integration settings.
type RAGConfig struct {
	Enabled         bool    `json:"enabled"`
	AutoRecallRP    bool    `json:"auto_recall_rp"`
	AutoRecallNovel bool    `json:"auto_recall_novel"`
	TopK            int     `json:"top_k"`
	ScoreThreshold  float64 `json:"score_threshold"`
	TimeoutMs       int     `json:"timeout_ms"`
}

// DefaultRAGConfig returns safe default settings for ReferenceRAG integration.
func DefaultRAGConfig() *RAGConfig {
	return &RAGConfig{
		Enabled:         false,
		AutoRecallRP:    true,
		AutoRecallNovel: true,
		TopK:            4,
		ScoreThreshold:  0.50,
		TimeoutMs:       2500,
	}
}

// RAGBinding associates a ReferenceRAG knowledge base with a novel or RP session.
type RAGBinding struct {
	KBID   string `json:"kb_id"`
	KBName string `json:"kb_name,omitempty"`
	Role   string `json:"role,omitempty"` // "lore" | "style" | "story_memory"
}

// DefaultSettings returns safe defaults pointing to local ai-gateway.
func DefaultSettings() Settings {
	t := true
	return Settings{
		BaseURL:                    "http://127.0.0.1:18096/v1",
		Model:                      "default",
		DetectSoftRefusal:          true,
		Temperature:                0.85,
		TopP:                       0.95,
		MaxOutputTokens:            4096,
		ContextWindow:              32768,
		AgentCompactThreshold:      0.78,
		AgentCompactTargetRatio:    0.35,
		AgentKeepRecentTurns:       4,
		AgentMaxToolSteps:          6,
		AgentToolBudgetChars:       2400,
		AgentMaxUploadMB:           10,
		AgentAutoCompact:           &t,
		AgentQueuePauseOnChangeSet: &t,
		SummaryTrigger:             12,
		DefaultPersona:             "旅行者",
		DefaultRPLength:            "long",
		DefaultNovelWords:          2000,
		TTSEnabled:                 false,
		TTSVoice:                   "",
		TTSSpeed:                   1.0,
		RAG:                        DefaultRAGConfig(),
		UpdatedAt:                  time.Now().UTC(),
	}
}

// NormalizeAgentSettings clamps and backfills agent/context parameters to safe bounds.
func (s *Settings) NormalizeAgentSettings() {
	if s.ContextWindow < 4096 {
		s.ContextWindow = 32768
	}
	if s.AgentCompactThreshold <= 0 {
		s.AgentCompactThreshold = 0.78
	}
	if s.AgentCompactThreshold < 0.50 {
		s.AgentCompactThreshold = 0.50
	}
	if s.AgentCompactThreshold > 0.95 {
		s.AgentCompactThreshold = 0.95
	}
	if s.AgentCompactTargetRatio <= 0 {
		s.AgentCompactTargetRatio = 0.35
	}
	if s.AgentCompactTargetRatio < 0.15 {
		s.AgentCompactTargetRatio = 0.15
	}
	if s.AgentCompactTargetRatio > 0.60 {
		s.AgentCompactTargetRatio = 0.60
	}
	if s.AgentCompactTargetRatio >= s.AgentCompactThreshold-0.10 {
		s.AgentCompactTargetRatio = s.AgentCompactThreshold - 0.15
		if s.AgentCompactTargetRatio < 0.15 {
			s.AgentCompactTargetRatio = 0.15
		}
	}
	if s.AgentKeepRecentTurns <= 0 {
		s.AgentKeepRecentTurns = 4
	}
	if s.AgentKeepRecentTurns < 2 {
		s.AgentKeepRecentTurns = 2
	}
	if s.AgentKeepRecentTurns > 12 {
		s.AgentKeepRecentTurns = 12
	}
	if s.AgentMaxToolSteps <= 0 {
		s.AgentMaxToolSteps = 6
	}
	if s.AgentMaxToolSteps > 12 {
		s.AgentMaxToolSteps = 12
	}
	if s.AgentToolBudgetChars <= 0 {
		s.AgentToolBudgetChars = 2400
	}
	if s.AgentToolBudgetChars < 800 {
		s.AgentToolBudgetChars = 800
	}
	if s.AgentToolBudgetChars > 8000 {
		s.AgentToolBudgetChars = 8000
	}
	if s.AgentMaxUploadMB <= 0 {
		s.AgentMaxUploadMB = 10
	}
	if s.AgentMaxUploadMB > 25 {
		s.AgentMaxUploadMB = 25
	}
	if s.AgentAutoCompact == nil {
		t := true
		s.AgentAutoCompact = &t
	}
	if s.AgentQueuePauseOnChangeSet == nil {
		t := true
		s.AgentQueuePauseOnChangeSet = &t
	}
}

// WorldBible groups shared world rules and lorebook entries.
type WorldBible struct {
	Revision    int64           `json:"revision"`
	Archived    bool            `json:"archived,omitempty"`
	ID          string          `json:"id"`
	Name        string          `json:"name"`
	Genre       string          `json:"genre"`
	GlobalRules string          `json:"global_rules"`
	Lorebook    []LorebookEntry `json:"lorebook"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
}

// LorebookEntry is a keyword-triggered world info snippet.
type LorebookEntry struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Keys     []string `json:"keys"`
	Content  string   `json:"content"`
	Priority int      `json:"priority"`
	Enabled  bool     `json:"enabled"`
}

// CharacterCard is compatible with SillyTavern Character Card V2 fields.
type CharacterCard struct {
	Revision     int64     `json:"revision"`
	Archived     bool      `json:"archived,omitempty"`
	ID           string    `json:"id"`
	WorldID      string    `json:"world_id,omitempty"`
	Name         string    `json:"name"`
	Avatar       string    `json:"avatar,omitempty"`
	Description  string    `json:"description"`
	Personality  string    `json:"personality"`
	Scenario     string    `json:"scenario"`
	FirstMes     string    `json:"first_mes"`
	MesExample   string    `json:"mes_example"`
	SystemPrompt string    `json:"system_prompt"`
	Tags         []string  `json:"tags,omitempty"`
	CreatorNotes string    `json:"creator_notes,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// SillyTavernCardV2 is the standard V2 JSON interchange format.
type SillyTavernCardV2 struct {
	Spec        string                `json:"spec"`
	SpecVersion string                `json:"spec_version"`
	Data        SillyTavernCardV2Data `json:"data"`
}

// SillyTavernCardV2Data holds V2 card payload fields.
type SillyTavernCardV2Data struct {
	Name         string   `json:"name"`
	Description  string   `json:"description"`
	Personality  string   `json:"personality"`
	Scenario     string   `json:"scenario"`
	FirstMes     string   `json:"first_mes"`
	MesExample   string   `json:"mes_example"`
	SystemPrompt string   `json:"system_prompt"`
	CreatorNotes string   `json:"creator_notes"`
	Tags         []string `json:"tags"`
}

// RPSession represents a single-character or group-chat roleplay session.
type RPSession struct {
	Revision           int64           `json:"revision"`
	Pinned             bool            `json:"pinned,omitempty"`
	FixedCharacters    []CharacterCard `json:"fixed_characters,omitempty"`
	FixedWorld         *WorldBible     `json:"fixed_world,omitempty"`
	SourceNovelID      string          `json:"source_novel_id,omitempty"`
	SourceChapterID    string          `json:"source_chapter_id,omitempty"`
	SourceChapterNo    int             `json:"source_chapter_no,omitempty"`
	IdempotencyKey     string          `json:"idempotency_key,omitempty"`
	ID                 string          `json:"id"`
	Title              string          `json:"title"`
	WorldID            string          `json:"world_id,omitempty"`
	CharacterIDs       []string        `json:"character_ids"`
	PersonaName        string          `json:"persona_name"`
	PersonaDesc        string          `json:"persona_desc,omitempty"`
	AuthorNote         string          `json:"author_note,omitempty"`
	RollingSummary     string          `json:"rolling_summary,omitempty"`
	SummaryUptoTurn    int             `json:"summary_upto_turn"`
	TurnCount          int             `json:"turn_count"`
	RPLength           string          `json:"rp_length,omitempty"`
	RPStyle            string          `json:"rp_style,omitempty"`
	RPModel            string          `json:"rp_model,omitempty"`
	ShowStatusPanel    bool            `json:"show_status_panel,omitempty"`
	ParentSessionID    string          `json:"parent_session_id,omitempty"`
	BranchedFromTurnID string          `json:"branched_from_turn_id,omitempty"`
	NarrativeState     string          `json:"narrative_state,omitempty"`
	StateTurns         int             `json:"state_turns,omitempty"`
	ActiveStrategies   []string        `json:"active_strategies,omitempty"`
	RAGBindings        []RAGBinding    `json:"rag_bindings,omitempty"`
	RAGDisabled        bool            `json:"rag_disabled,omitempty"`
	CreatedAt          time.Time       `json:"created_at"`
	UpdatedAt          time.Time       `json:"updated_at"`
}

// RPTurn is one conversation turn supporting multiple swipe candidates.
type RPTurn struct {
	ID                 string        `json:"id"`
	Role               string        `json:"role"` // "user" | "assistant" | "system"
	SpeakerID          string        `json:"speaker_id,omitempty"`
	SpeakerName        string        `json:"speaker_name,omitempty"`
	ActiveCandidateIdx int           `json:"active_candidate_idx"`
	Candidates         []RPCandidate `json:"candidates"`
	CreatedAt          time.Time     `json:"created_at"`
	UpdatedAt          time.Time     `json:"updated_at"`
}

// ActiveContent returns the currently selected candidate content.
func (t RPTurn) ActiveContent() string {
	if len(t.Candidates) == 0 {
		return ""
	}
	idx := t.ActiveCandidateIdx
	if idx < 0 || idx >= len(t.Candidates) {
		idx = 0
	}
	return t.Candidates[idx].Content
}

// ActiveStatus returns the status of the currently selected candidate.
func (t RPTurn) ActiveStatus() string {
	if len(t.Candidates) == 0 {
		return ""
	}
	idx := t.ActiveCandidateIdx
	if idx < 0 || idx >= len(t.Candidates) {
		idx = 0
	}
	return t.Candidates[idx].Status
}

// RPCandidate is one generated or edited variant of a turn.
type RPCandidate struct {
	Content       string    `json:"content"`
	Model         string    `json:"model,omitempty"`
	Status        string    `json:"status,omitempty"` // "done" | "interrupted" | "edited" | "refused"
	TokenEstimate int       `json:"token_estimate,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
}

// RPSessionDetail bundles session metadata with its turns.
type RPSessionDetail struct {
	Session RPSession `json:"session"`
	Turns   []RPTurn  `json:"turns"`
}

// NovelPerson deliberately excludes RP instructions, dialogue and creator notes.
type NovelPerson struct {
	ID             string            `json:"id"`
	Mode           string            `json:"mode,omitempty"` // "local" | "pinned" | "linked"
	SourceID       string            `json:"source_id,omitempty"`
	SourceRevision int64             `json:"source_revision,omitempty"`
	Name           string            `json:"name"`
	Description    string            `json:"description"`
	Personality    string            `json:"personality"`
	Overrides      map[string]string `json:"overrides,omitempty"`
}

// EffectiveMode returns the normalized binding mode for a NovelPerson.
func (p NovelPerson) EffectiveMode() string {
	if p.Mode != "" {
		return p.Mode
	}
	if p.SourceID != "" {
		return "pinned"
	}
	return "local"
}

// NovelProject represents a structured novel workspace.
type NovelProject struct {
	MemoryDocuments map[string]bool `json:"memory_documents,omitempty"`
	AutoSyncMemory  bool            `json:"auto_sync_memory,omitempty"`
	DocumentsHash   string          `json:"documents_hash"`
	Cast            []NovelPerson   `json:"cast,omitempty"`
	FixedWorld      *WorldBible     `json:"fixed_world,omitempty"`
	Revision        int64           `json:"revision"`
	Bible           string          `json:"bible,omitempty"`
	ImportedKeys    []string        `json:"imported_keys,omitempty"`
	LegacyConfirmed bool            `json:"legacy_confirmed,omitempty"`

	ID           string       `json:"id"`
	WorldID      string       `json:"world_id,omitempty"`
	CharacterIDs []string     `json:"character_ids,omitempty"`
	Title        string       `json:"title"`
	Premise      string       `json:"premise"`
	StyleGuide   string       `json:"style_guide"`
	OutlineMD    string       `json:"outline_md"`
	ChapterCount int          `json:"chapter_count"`
	RAGBindings  []RAGBinding `json:"rag_bindings,omitempty"`
	RAGDisabled  bool         `json:"rag_disabled,omitempty"`
	CreatedAt    time.Time    `json:"created_at"`
	UpdatedAt    time.Time    `json:"updated_at"`
}

// NovelChapter represents one chapter within a NovelProject.
type NovelChapter struct {
	InMemory     bool   `json:"in_memory"`
	BodyHash     string `json:"body_hash"`
	SummaryStale bool   `json:"summary_stale,omitempty"`
	Revision     int64  `json:"revision"`

	ID        string    `json:"id"`
	ProjectID string    `json:"project_id"`
	ChapterNo int       `json:"chapter_no"`
	Volume    string    `json:"volume,omitempty"`
	Title     string    `json:"title"`
	BeatSheet string    `json:"beat_sheet"`
	ContentMD string    `json:"content_md"`
	Summary   string    `json:"summary"`
	Status    string    `json:"status"` // "draft" | "generated" | "interrupted" | "revised"
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// NovelDetail bundles a novel project with its ordered chapters.
type NovelDetail struct {
	Project  NovelProject   `json:"project"`
	Chapters []NovelChapter `json:"chapters"`
}

// ImportJob status constants matching the Import Job FSM.
const (
	ImportStatusUploaded        = "uploaded"
	ImportStatusParsing         = "parsing"
	ImportStatusEncodingConfirm = "encoding_confirm"
	ImportStatusPreviewReady    = "preview_ready"
	ImportStatusCommitting      = "committing"
	ImportStatusCommitted       = "committed"
	ImportStatusEnrichingAI     = "enriching_ai"
	ImportStatusPartialEnriched = "partial_enriched"
	ImportStatusCompleted       = "completed"
	ImportStatusFailed          = "failed"
	ImportStatusCancelled       = "cancelled"
	ImportStatusExpired         = "expired"
)

// Canonical chapter/selection rewrite dimension presets.
const (
	RewritePresetPolishProse   = "polish_prose"
	RewritePresetPacingTighten = "pacing_tighten"
	RewritePresetExpandScene   = "expand_scene"
	RewritePresetShiftPOV      = "shift_pov"
	RewritePresetDialogueVivid = "dialogue_vivid"
	RewritePresetPlotRevision  = "plot_revision"
)

// ImportJob tracks an external novel import staging session persisted under <stateDir>/.imports/<id>/job.json.
type ImportJob struct {
	ID               string               `json:"id"`
	Status           string               `json:"status"` // uploaded|parsing|encoding_confirm|preview_ready|committing|committed|enriching_ai|partial_enriched|completed|failed|cancelled|expired
	Filename         string               `json:"filename"`
	Format           string               `json:"format"` // txt|md|epub|docx|zip|paste
	SourceSize       int64                `json:"source_size"`
	SourceSHA256     string               `json:"source_sha256"`
	DetectedEncoding string               `json:"detected_encoding"`
	EncodingConf     string               `json:"encoding_confidence"` // high|medium|uncertain
	EncodingPreviews map[string]string    `json:"encoding_previews,omitempty"`
	SplitStrategy    string               `json:"split_strategy"` // auto|zh_standard|en_chapter|markdown|length|custom|one_file_per_chapter
	CustomRegex      string               `json:"custom_regex,omitempty"`
	MaxChunkWords    int                  `json:"max_chunk_words,omitempty"`
	TargetMode       string               `json:"target_mode"` // create_new|append_existing
	TargetNovelID    string               `json:"target_novel_id,omitempty"`
	Title            string               `json:"title"`
	Author           string               `json:"author,omitempty"`
	Premise          string               `json:"premise,omitempty"`
	Tags             []string             `json:"tags,omitempty"`
	Chapters         []ImportChapterEntry `json:"chapters"`
	TotalChapters    int                  `json:"total_chapters,omitempty"`
	TotalWords       int                  `json:"total_words"`
	CommittedNovelID string               `json:"committed_novel_id,omitempty"`
	Error            string               `json:"error,omitempty"`
	CreatedAt        time.Time            `json:"created_at"`
	ExpiresAt        time.Time            `json:"expires_at"`
}

// ImportChapterEntry holds metadata for one staged chapter; full text is read on demand from disk.
type ImportChapterEntry struct {
	Index     int      `json:"index"`
	Volume    string   `json:"volume,omitempty"`
	Title     string   `json:"title"`
	WordCount int      `json:"word_count"`
	Preview   string   `json:"preview"`            // first 160 runes summary; full text read on demand from staging file
	Warnings  []string `json:"warnings,omitempty"` // too_short|too_long|number_gap|duplicate_title|prologue_preamble
	Excluded  bool     `json:"excluded,omitempty"`
	FilePath  string   `json:"-"` // internal staging path, never exposed to frontend
}

// RewriteJob status constants matching the batch chapter rewrite FSM.
const (
	RewriteStatusQueued          = "queued"
	RewriteStatusRunning         = "running"
	RewriteStatusPaused          = "paused"
	RewriteStatusPausedForReview = "paused_for_review"
	RewriteStatusPausedOnError   = "paused_on_error"
	RewriteStatusReadyToApply    = "ready_to_apply"
	RewriteStatusCompleted       = "completed"
	RewriteStatusCancelled       = "cancelled"
)

// RewriteChapterItem status constants.
const (
	RewriteItemPending        = "pending"
	RewriteItemGenerating     = "generating"
	RewriteItemReadyForReview = "ready_for_review"
	RewriteItemApplied        = "applied"
	RewriteItemDiscarded      = "discarded"
	RewriteItemFailed         = "failed"
)

// Batch rewrite review policies.
const (
	RewritePolicyAutoStageAll = "auto_stage_all"
	RewritePolicyStepByStep   = "step_by_step"
	RewritePolicyReviewEach   = "review_each"
)

// RewriteJob tracks a persisted multi-chapter batch rewrite job under
// <stateDir>/novels/<novelId>/.story-studio/jobs/<jobId>/job.json.
type RewriteJob struct {
	ID                  string               `json:"id"`
	NovelID             string               `json:"novel_id"`
	Status              string               `json:"status"`        // queued|running|paused|paused_for_review|ready_to_apply|paused_on_error|completed|cancelled
	ReviewPolicy        string               `json:"review_policy"` // auto_stage_all|step_by_step|review_each
	BaseProjectRevision int64                `json:"base_project_revision"`
	Presets             []string             `json:"presets,omitempty"`
	GlobalInstruction   string               `json:"global_instruction"`
	PreserveConstraints string               `json:"preserve_constraints,omitempty"`
	TargetWords         int                  `json:"target_words,omitempty"`
	UseNextAnchor       bool                 `json:"use_next_anchor"`
	AutoSummary         bool                 `json:"auto_summary"`
	Items               []RewriteChapterItem `json:"items"`
	CurrentIndex        int                  `json:"current_index"`
	Error               string               `json:"error,omitempty"`
	CreatedAt           time.Time            `json:"created_at"`
	UpdatedAt           time.Time            `json:"updated_at"`
}

// IsTerminal reports whether the rewrite job is in a finished terminal state.
func (j RewriteJob) IsTerminal() bool {
	return j.Status == RewriteStatusCompleted || j.Status == RewriteStatusCancelled
}

// IsStepByStep reports whether the job pauses after each chapter for review.
func (j RewriteJob) IsStepByStep() bool {
	return j.ReviewPolicy == RewritePolicyStepByStep || j.ReviewPolicy == RewritePolicyReviewEach
}

// RewriteChapterItem tracks per-chapter state and baseline optimistic lock snapshots.
type RewriteChapterItem struct {
	ChapterID        string `json:"chapter_id"`
	ChapterNo        int    `json:"chapter_no"`
	Title            string `json:"title"`
	BaseRevision     int64  `json:"base_revision"`
	BaseBodyHash     string `json:"base_body_hash"`
	Status           string `json:"status"` // pending|generating|ready_for_review|applied|discarded|failed
	ChapterNote      string `json:"chapter_note,omitempty"`
	CandidateWords   int    `json:"candidate_words,omitempty"`
	CandidateSummary string `json:"candidate_summary,omitempty"`
	Attempts         int    `json:"attempts"`
	Error            string `json:"error,omitempty"`
}

// RewriteConflictChapter carries the 3-way comparison payload when a chapter
// was modified on disk while a rewrite job was in progress.
type RewriteConflictChapter struct {
	ChapterID       string `json:"chapter_id"`
	ChapterNo       int    `json:"chapter_no"`
	Title           string `json:"title"`
	BaseRevision    int64  `json:"base_revision"`
	CurrentRevision int64  `json:"current_revision"`
	BaseBodyHash    string `json:"base_body_hash"`
	CurrentBodyHash string `json:"current_body_hash"`
	Base            string `json:"base"`
	Current         string `json:"current"`
	Candidate       string `json:"candidate"`
	Reason          string `json:"reason,omitempty"`
}

// DiffBlock represents one paragraph-level diff hunk between baseline and candidate text.
type DiffBlock struct {
	Kind      string `json:"kind"` // equal|replace|delete|insert
	Base      string `json:"base,omitempty"`
	Candidate string `json:"candidate,omitempty"`
}

// RewriteChapterDiff bundles 3-way content and precomputed paragraph diff blocks.
type RewriteChapterDiff struct {
	ChapterID        string      `json:"chapter_id"`
	ChapterNo        int         `json:"chapter_no"`
	Title            string      `json:"title"`
	BaseRevision     int64       `json:"base_revision"`
	CurrentRevision  int64       `json:"current_revision"`
	BaseBodyHash     string      `json:"base_body_hash"`
	CurrentBodyHash  string      `json:"current_body_hash"`
	HasConflict      bool        `json:"has_conflict"`
	Base             string      `json:"base"`
	Current          string      `json:"current"`
	Candidate        string      `json:"candidate"`
	CandidateSummary string      `json:"candidate_summary,omitempty"`
	Blocks           []DiffBlock `json:"blocks"`
}
