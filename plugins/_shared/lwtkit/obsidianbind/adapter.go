package obsidianbind

import (
	"context"
	"time"
)

// SourceEntry represents a single logical document or asset scanned from a source plugin.
type SourceEntry struct {
	// LogicalPath is the POSIX relative path inside TargetSubdir (e.g. "chapters/001-intro.md").
	LogicalPath string `json:"logicalPath"`
	// SourceKey is the stable primary key in the source plugin (e.g. StoredFile.ID / ItemID / Chapter.ID).
	SourceKey string `json:"sourceKey"`
	// Kind is one of "markdown", "asset", or "folder_note".
	Kind string `json:"kind"`
	// ContentHash is the SHA-256 hex digest of the normalized content.
	ContentHash string `json:"contentHash"`
	// ModifiedAt is the last modification timestamp in UTC.
	ModifiedAt time.Time `json:"modifiedAt"`
	// ReadOnly indicates this entry cannot be written back to the source plugin.
	ReadOnly bool `json:"readOnly,omitempty"`
	// Deleted indicates the entry was removed on the source side since the previous cursor.
	Deleted bool `json:"deleted,omitempty"`
	// Frontmatter carries optional structured YAML frontmatter metadata (e.g. lwt_source, lwt_id).
	Frontmatter map[string]any `json:"frontmatter,omitempty"`
	// Content optionally carries inline rendered content when returned by pull-diff.
	Content string `json:"content,omitempty"`
}

// AdapterCapabilities declares what an ObsidianPathAdapter implementation supports.
type AdapterCapabilities struct {
	SupportsBiDir         bool           `json:"supportsBiDir"`
	SupportsAssets        bool           `json:"supportsAssets"`
	SupportedStrategies   []SyncStrategy `json:"supportedStrategies,omitempty"`
	DefaultConflictPolicy ConflictPolicy `json:"defaultConflictPolicy,omitempty"`
}

// ObsidianPathAdapter abstracts source-plugin storage formats, scanning, Markdown rendering,
// and optional bidirectional write-back into a uniform contract.
type ObsidianPathAdapter interface {
	// Type returns the unique adapter identifier (e.g. "resource-hub", "signal-watch", "story-studio-novel", "generic-dir").
	Type() string
	// ValidateSource checks that the source slot exists and is accessible for the given BindingSpec.
	ValidateSource(ctx context.Context, spec BindingSpec) error
	// Scan returns entries changed since sinceCursor along with the next opaque cursor.
	Scan(ctx context.Context, spec BindingSpec, sinceCursor string) ([]SourceEntry, string, error)
	// RenderMarkdown renders a scanned SourceEntry into final Markdown bytes ready for the Obsidian Vault.
	RenderMarkdown(ctx context.Context, spec BindingSpec, entry SourceEntry) ([]byte, error)
	// ApplyBack writes a Vault edit back to the source plugin, guarded by baseHash to prevent silent overwrites.
	ApplyBack(ctx context.Context, spec BindingSpec, relPath string, content []byte, baseHash string) error
	// Capabilities returns the static feature set of this adapter.
	Capabilities() AdapterCapabilities
}
