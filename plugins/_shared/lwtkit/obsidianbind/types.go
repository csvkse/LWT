package obsidianbind

import (
	"errors"
	"fmt"
	"path"
	"strings"
	"time"
)

// SchemaVersion is the current obsidianbind contract schema version.
const SchemaVersion = "1.0"

// BindingMetadataFile is the hidden binding state file placed at the root of each bound subdir.
const BindingMetadataFile = ".lwt-binding.json"

// BindingState represents the lifecycle state of an Obsidian plugin path binding.
type BindingState string

const (
	StateUnbound    BindingState = "UNBOUND"
	StateValidating BindingState = "VALIDATING"
	StateBinding    BindingState = "BINDING"
	StateBound      BindingState = "BOUND"
	StateSyncing    BindingState = "SYNCING"
	StateDrifted    BindingState = "DRIFTED"
	StateConflict   BindingState = "CONFLICT"
	StateError      BindingState = "ERROR"
	StateUnbinding  BindingState = "UNBINDING"
)

// Valid reports whether s is a recognized BindingState.
func (s BindingState) Valid() bool {
	switch s {
	case StateUnbound,
		StateValidating,
		StateBinding,
		StateBound,
		StateSyncing,
		StateDrifted,
		StateConflict,
		StateError,
		StateUnbinding:
		return true
	default:
		return false
	}
}

// IsTransient reports whether s is an in-flight state that requires crash recovery on restart.
func (s BindingState) IsTransient() bool {
	switch s {
	case StateValidating, StateBinding, StateSyncing, StateUnbinding:
		return true
	default:
		return false
	}
}

// CanTransitionTo checks whether transitioning from s to next is permitted by the BindingFSM.
func (s BindingState) CanTransitionTo(next BindingState) bool {
	if !s.Valid() || !next.Valid() {
		return false
	}
	switch s {
	case StateUnbound:
		return next == StateValidating
	case StateValidating:
		return next == StateBinding || next == StateError || next == StateDrifted
	case StateBinding:
		return next == StateSyncing || next == StateBound || next == StateError || next == StateDrifted
	case StateBound:
		return next == StateSyncing || next == StateDrifted || next == StateUnbinding
	case StateSyncing:
		return next == StateBound || next == StateConflict || next == StateError || next == StateDrifted
	case StateDrifted:
		return next == StateSyncing || next == StateUnbinding
	case StateConflict:
		return next == StateSyncing || next == StateUnbinding
	case StateError:
		return next == StateValidating || next == StateUnbinding
	case StateUnbinding:
		return next == StateUnbound || next == StateError
	default:
		return false
	}
}

// SyncStrategy defines how content is synchronized between a source plugin and an Obsidian Vault.
type SyncStrategy string

const (
	StrategySymlinkBind      SyncStrategy = "symlink_bind"
	StrategyMirrorOneWay     SyncStrategy = "mirror_one_way"
	StrategyBidirIncremental SyncStrategy = "bidir_incremental"
	StrategyOnDemandSnapshot SyncStrategy = "on_demand_snapshot"
)

// Valid reports whether st is a recognized SyncStrategy.
func (st SyncStrategy) Valid() bool {
	switch st {
	case StrategySymlinkBind,
		StrategyMirrorOneWay,
		StrategyBidirIncremental,
		StrategyOnDemandSnapshot:
		return true
	default:
		return false
	}
}

// IsBiDir reports whether the strategy supports writing changes back from Obsidian to the source plugin.
func (st SyncStrategy) IsBiDir() bool {
	return st == StrategyBidirIncremental
}

// ConflictPolicy defines how three-way conflicts are resolved during bidirectional sync.
type ConflictPolicy string

const (
	ConflictKeepBothRename ConflictPolicy = "keep_both_rename"
	ConflictSourceWins     ConflictPolicy = "source_wins"
	ConflictObsidianWins   ConflictPolicy = "obsidian_wins"
	ConflictManual         ConflictPolicy = "manual"
)

// Valid reports whether p is a recognized ConflictPolicy.
func (p ConflictPolicy) Valid() bool {
	switch p {
	case ConflictKeepBothRename,
		ConflictSourceWins,
		ConflictObsidianWins,
		ConflictManual:
		return true
	default:
		return false
	}
}

// ExportSlot describes a single bindable resource slot exposed by a source plugin.
type ExportSlot struct {
	SlotID                string            `json:"slotId"`
	Label                 string            `json:"label"`
	Description           string            `json:"description,omitempty"`
	DefaultSubdir         string            `json:"defaultSubdir"`
	SupportedStrategies   []SyncStrategy    `json:"supportedStrategies"`
	DefaultStrategy       SyncStrategy      `json:"defaultStrategy"`
	DefaultConflictPolicy ConflictPolicy    `json:"defaultConflictPolicy,omitempty"`
	SupportsWebhookPush   bool              `json:"supportsWebhookPush,omitempty"`
	ReadOnly              bool              `json:"readOnly,omitempty"`
	Metadata              map[string]string `json:"metadata,omitempty"`
}

// Validate checks that an ExportSlot is well-formed.
func (s ExportSlot) Validate() error {
	if strings.TrimSpace(s.SlotID) == "" {
		return errors.New("slotId is required")
	}
	if strings.TrimSpace(s.Label) == "" {
		return errors.New("label is required")
	}
	if _, err := NormalizeSubdir(s.DefaultSubdir); err != nil {
		return fmt.Errorf("invalid defaultSubdir: %w", err)
	}
	if len(s.SupportedStrategies) == 0 {
		return errors.New("supportedStrategies must not be empty")
	}
	defaultIncluded := false
	for _, st := range s.SupportedStrategies {
		if !st.Valid() {
			return fmt.Errorf("invalid supportedStrategy %q", st)
		}
		if st == s.DefaultStrategy {
			defaultIncluded = true
		}
	}
	if !s.DefaultStrategy.Valid() {
		return fmt.Errorf("invalid defaultStrategy %q", s.DefaultStrategy)
	}
	if !defaultIncluded {
		return fmt.Errorf("defaultStrategy %q must be in supportedStrategies", s.DefaultStrategy)
	}
	if s.DefaultConflictPolicy != "" && !s.DefaultConflictPolicy.Valid() {
		return fmt.Errorf("invalid defaultConflictPolicy %q", s.DefaultConflictPolicy)
	}
	return nil
}

// PluginExportSpec is the self-describing manifest returned by a source plugin's
// GET /api/v1/obsidian-binding/manifest endpoint.
type PluginExportSpec struct {
	SchemaVersion string       `json:"schemaVersion"`
	PluginID      string       `json:"pluginId"`
	PluginName    string       `json:"pluginName"`
	AdapterType   string       `json:"adapterType"`
	Slots         []ExportSlot `json:"slots"`
}

// Validate verifies that a PluginExportSpec adheres to the obsidianbind contract.
func (p PluginExportSpec) Validate() error {
	if strings.TrimSpace(p.SchemaVersion) == "" {
		return errors.New("schemaVersion is required")
	}
	if strings.TrimSpace(p.PluginID) == "" {
		return errors.New("pluginId is required")
	}
	if strings.TrimSpace(p.PluginName) == "" {
		return errors.New("pluginName is required")
	}
	if strings.TrimSpace(p.AdapterType) == "" {
		return errors.New("adapterType is required")
	}
	seen := make(map[string]struct{}, len(p.Slots))
	for i, slot := range p.Slots {
		if err := slot.Validate(); err != nil {
			return fmt.Errorf("slots[%d]: %w", i, err)
		}
		if _, dup := seen[slot.SlotID]; dup {
			return fmt.Errorf("duplicate slotId %q", slot.SlotID)
		}
		seen[slot.SlotID] = struct{}{}
	}
	return nil
}

// BindingSpec carries the binding parameters passed to an ObsidianPathAdapter.
type BindingSpec struct {
	BindingID      string         `json:"bindingId"`
	SourcePluginID string         `json:"sourcePluginId"`
	SlotID         string         `json:"slotId"`
	AdapterType    string         `json:"adapterType"`
	VaultID        string         `json:"vaultId"`
	TargetSubdir   string         `json:"targetSubdir"`
	Strategy       SyncStrategy   `json:"strategy"`
	ConflictPolicy ConflictPolicy `json:"conflictPolicy"`
	WithFolderNote bool           `json:"withFolderNote,omitempty"`
	IncludeGlobs   []string       `json:"includeGlobs,omitempty"`
	ExcludeGlobs   []string       `json:"excludeGlobs,omitempty"`
	Options        map[string]any `json:"options,omitempty"`
}

// BindRequest is the payload for POST /api/v1/bindings.
type BindRequest struct {
	IdempotencyKey string         `json:"idempotencyKey,omitempty"`
	SourcePluginID string         `json:"sourcePluginId"`
	SlotID         string         `json:"slotId"`
	AdapterType    string         `json:"adapterType,omitempty"`
	VaultID        string         `json:"vaultId"`
	TargetSubdir   string         `json:"targetSubdir"`
	Strategy       SyncStrategy   `json:"strategy"`
	ConflictPolicy ConflictPolicy `json:"conflictPolicy,omitempty"`
	InitialSync    bool           `json:"initialSync,omitempty"`
	WithFolderNote bool           `json:"withFolderNote,omitempty"`
	IncludeGlobs   []string       `json:"includeGlobs,omitempty"`
	ExcludeGlobs   []string       `json:"excludeGlobs,omitempty"`
	Options        map[string]any `json:"options,omitempty"`
}

// Validate validates BindRequest fields and normalizes defaults check.
func (r BindRequest) Validate() error {
	if strings.TrimSpace(r.SourcePluginID) == "" {
		return errors.New("sourcePluginId is required")
	}
	if strings.TrimSpace(r.SlotID) == "" {
		return errors.New("slotId is required")
	}
	if strings.TrimSpace(r.VaultID) == "" {
		return errors.New("vaultId is required")
	}
	if _, err := NormalizeSubdir(r.TargetSubdir); err != nil {
		return fmt.Errorf("invalid targetSubdir: %w", err)
	}
	if !r.Strategy.Valid() {
		return fmt.Errorf("invalid strategy %q", r.Strategy)
	}
	if r.ConflictPolicy != "" && !r.ConflictPolicy.Valid() {
		return fmt.Errorf("invalid conflictPolicy %q", r.ConflictPolicy)
	}
	return nil
}

// BindResponse is returned by POST /api/v1/bindings.
type BindResponse struct {
	OK            bool          `json:"ok"`
	IdempotentHit bool          `json:"idempotentHit,omitempty"`
	Binding       BindingRecord `json:"binding"`
	InitialSync   *SyncResult   `json:"initialSync,omitempty"`
}

// SyncRequest is the payload for POST /api/v1/bindings/{id}/sync.
type SyncRequest struct {
	BindingID   string `json:"bindingId,omitempty"`
	DryRun      bool   `json:"dryRun,omitempty"`
	ForceFull   bool   `json:"forceFull,omitempty"`
	SinceCursor string `json:"sinceCursor,omitempty"`
	Trigger     string `json:"trigger,omitempty"`
}

// ConflictItem records a single unresolved or renamed conflict entry.
type ConflictItem struct {
	Path             string    `json:"path"`
	SourceKey        string    `json:"sourceKey,omitempty"`
	BaseHash         string    `json:"baseHash,omitempty"`
	SourceHash       string    `json:"sourceHash,omitempty"`
	VaultHash        string    `json:"vaultHash,omitempty"`
	Reason           string    `json:"reason,omitempty"`
	ConflictCopyPath string    `json:"conflictCopyPath,omitempty"`
	DetectedAt       time.Time `json:"detectedAt"`
}

// SyncResult summarizes the outcome of a single sync run.
type SyncResult struct {
	JobID        string         `json:"jobId,omitempty"`
	BindingID    string         `json:"bindingId"`
	State        BindingState   `json:"state"`
	DryRun       bool           `json:"dryRun,omitempty"`
	Added        int            `json:"added"`
	Updated      int            `json:"updated"`
	Deleted      int            `json:"deleted"`
	Skipped      int            `json:"skipped"`
	AppliedBack  int            `json:"appliedBack,omitempty"`
	Conflicts    []ConflictItem `json:"conflicts,omitempty"`
	Cursor       string         `json:"cursor,omitempty"`
	ErrorCode    string         `json:"errorCode,omitempty"`
	ErrorMessage string         `json:"errorMessage,omitempty"`
	StartedAt    time.Time      `json:"startedAt"`
	FinishedAt   time.Time      `json:"finishedAt"`
	DurationMs   int64          `json:"durationMs"`
}

// BindingStats tracks aggregate synchronization metrics for a binding.
type BindingStats struct {
	TotalFiles          int   `json:"totalFiles"`
	SyncedCount         int   `json:"syncedCount"`
	ConflictCount       int   `json:"conflictCount"`
	ConsecutiveFailures int   `json:"consecutiveFailures"`
	LastSyncDurationMs  int64 `json:"lastSyncDurationMs,omitempty"`
}

// BindingRecord is the persisted registry record for a plugin-to-Obsidian binding.
type BindingRecord struct {
	ID             string         `json:"id"`
	IdempotencyKey string         `json:"idempotencyKey,omitempty"`
	SourcePluginID string         `json:"sourcePluginId"`
	SlotID         string         `json:"slotId"`
	AdapterType    string         `json:"adapterType"`
	VaultID        string         `json:"vaultId"`
	TargetSubdir   string         `json:"targetSubdir"`
	Strategy       SyncStrategy   `json:"strategy"`
	ConflictPolicy ConflictPolicy `json:"conflictPolicy"`
	WithFolderNote bool           `json:"withFolderNote,omitempty"`
	State          BindingState   `json:"state"`
	Cursor         string         `json:"cursor,omitempty"`
	Stats          BindingStats   `json:"stats"`
	Conflicts      []ConflictItem `json:"conflicts,omitempty"`
	LastErrorCode  string         `json:"lastErrorCode,omitempty"`
	LastError      string         `json:"lastError,omitempty"`
	CreatedAt      time.Time      `json:"createdAt"`
	UpdatedAt      time.Time      `json:"updatedAt"`
	LastSyncedAt   *time.Time     `json:"lastSyncedAt,omitempty"`
	NextRetryAt    *time.Time     `json:"nextRetryAt,omitempty"`
}

// BindingStatusResponse is returned when querying the live status of a binding.
type BindingStatusResponse struct {
	Binding         BindingRecord `json:"binding"`
	Healthy         bool          `json:"healthy"`
	ActiveConflicts int           `json:"activeConflicts"`
	LastResult      *SyncResult   `json:"lastResult,omitempty"`
}

// PullDiffRequest is sent to a source plugin's POST /api/v1/obsidian-binding/pull-diff.
type PullDiffRequest struct {
	SlotID      string `json:"slotId"`
	SinceCursor string `json:"sinceCursor,omitempty"`
	Limit       int    `json:"limit,omitempty"`
}

// PullDiffResponse is returned by a source plugin's POST /api/v1/obsidian-binding/pull-diff.
type PullDiffResponse struct {
	Entries    []SourceEntry `json:"entries"`
	NextCursor string        `json:"nextCursor,omitempty"`
	HasMore    bool          `json:"hasMore,omitempty"`
}

// ApplyBackRequest is sent to a bidirectional source plugin's POST /api/v1/obsidian-binding/apply-back.
type ApplyBackRequest struct {
	SlotID           string `json:"slotId"`
	LogicalPath      string `json:"logicalPath"`
	Content          string `json:"content"`
	ExpectedBaseHash string `json:"expectedBaseHash"`
}

// ApplyBackResponse is returned by a bidirectional source plugin's POST /api/v1/obsidian-binding/apply-back.
type ApplyBackResponse struct {
	OK            bool   `json:"ok"`
	NewSourceHash string `json:"newSourceHash,omitempty"`
	Conflict      bool   `json:"conflict,omitempty"`
	Message       string `json:"message,omitempty"`
}

// NormalizeSubdir validates and normalizes a Vault target subdirectory to clean POSIX form
// (no leading/trailing slash, no path traversal, no reserved hidden directories).
func NormalizeSubdir(raw string) (string, error) {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if s == "" {
		return "", errors.New("subdir must not be empty")
	}
	if strings.ContainsRune(s, '\x00') {
		return "", errors.New("subdir must not contain NUL bytes")
	}
	if strings.HasPrefix(s, "/") {
		return "", errors.New("subdir must be a relative path")
	}
	// Reject raw traversal segments before path.Clean collapses them.
	for _, seg := range strings.Split(s, "/") {
		if seg == ".." {
			return "", errors.New("subdir must not contain '..'")
		}
	}
	cleaned := strings.Trim(path.Clean(s), "/")
	if cleaned == "" || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", errors.New("subdir resolves outside vault root")
	}
	for _, seg := range strings.Split(cleaned, "/") {
		lower := strings.ToLower(seg)
		if lower == ".obsidian" || lower == ".git" || lower == ".trash" || lower == BindingMetadataFile {
			return "", fmt.Errorf("subdir segment %q is reserved", seg)
		}
	}
	return cleaned, nil
}

// SubdirsOverlap reports whether two normalized subdirectories are equal or one is an ancestor of the other.
func SubdirsOverlap(a, b string) bool {
	na, errA := NormalizeSubdir(a)
	nb, errB := NormalizeSubdir(b)
	if errA != nil || errB != nil {
		return false
	}
	if na == nb {
		return true
	}
	return strings.HasPrefix(na, nb+"/") || strings.HasPrefix(nb, na+"/")
}
