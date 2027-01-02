package binding

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"lwt/obsidian-vault/internal/security"
	"lwt/shared/lwtkit"
	"lwt/shared/lwtkit/obsidianbind"
)

const (
	// DefaultSuppressionDuration is the 1.5s loop-suppression window after self-writes.
	DefaultSuppressionDuration = 1500 * time.Millisecond
	// DefaultMassDeleteRatio is the 30% threshold for the bidirectional mass-delete guard.
	DefaultMassDeleteRatio = 0.30
	// DefaultMassDeleteMinDeleted avoids false positives on single-file deletions in tiny folders.
	DefaultMassDeleteMinDeleted = 2
)

var (
	ErrBiDirUnsupported  = errors.New("adapter does not support bidirectional sync")
	ErrStrategyUnknown   = errors.New("unsupported sync strategy")
	ErrInvalidSymlinkSrc = errors.New("invalid or restricted symlink source directory")
)

// FileBaseline stores the three-way sync baseline hashes for a single relative file path.
type FileBaseline struct {
	SourceKey  string    `json:"sourceKey,omitempty"`
	BaseHash   string    `json:"baseHash"`
	SourceHash string    `json:"sourceHash,omitempty"`
	VaultHash  string    `json:"vaultHash,omitempty"`
	ModifiedAt time.Time `json:"modifiedAt,omitempty"`
}

// BindingManifest is persisted to <vaultRoot>/<targetSubdir>/.lwt-binding.json.
type BindingManifest struct {
	SchemaVersion  string                    `json:"schemaVersion"`
	BindingID      string                    `json:"bindingId"`
	SourcePluginID string                    `json:"sourcePluginId"`
	SlotID         string                    `json:"slotId"`
	Strategy       obsidianbind.SyncStrategy `json:"strategy"`
	Cursor         string                    `json:"cursor,omitempty"`
	UpdatedAt      time.Time                 `json:"updatedAt"`
	Files          map[string]FileBaseline   `json:"files"`
	Snapshots      []string                  `json:"snapshots,omitempty"`
}

// LoadManifest reads .lwt-binding.json from the target subdirectory.
// Returns an empty initialized manifest when the file does not exist yet.
func LoadManifest(vaultRoot, targetSubdir string) (*BindingManifest, error) {
	rel := path.Join(targetSubdir, obsidianbind.BindingMetadataFile)
	abs, _, err := security.ResolveInsideVault(vaultRoot, rel)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return &BindingManifest{
				SchemaVersion: obsidianbind.SchemaVersion,
				Files:         make(map[string]FileBaseline),
			}, nil
		}
		return nil, err
	}
	var m BindingManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("parse %s: %w", obsidianbind.BindingMetadataFile, err)
	}
	if m.Files == nil {
		m.Files = make(map[string]FileBaseline)
	}
	if m.SchemaVersion == "" {
		m.SchemaVersion = obsidianbind.SchemaVersion
	}
	return &m, nil
}

// SaveManifest atomically writes .lwt-binding.json inside the target subdirectory.
func SaveManifest(vaultRoot, targetSubdir string, m *BindingManifest) error {
	if m.SchemaVersion == "" {
		m.SchemaVersion = obsidianbind.SchemaVersion
	}
	if m.Files == nil {
		m.Files = make(map[string]FileBaseline)
	}
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	rel := path.Join(targetSubdir, obsidianbind.BindingMetadataFile)
	_, _, err = security.WriteFileAtomicInVault(vaultRoot, rel, data, 0o644)
	return err
}

// SuppressionWindow tracks recently self-written Vault paths to suppress fsnotify echo loops.
type SuppressionWindow struct {
	mu       sync.Mutex
	duration time.Duration
	nowFn    func() time.Time
	entries  map[string]time.Time
}

// NewSuppressionWindow constructs a SuppressionWindow with the given duration (defaults to 1.5s).
func NewSuppressionWindow(duration time.Duration, nowFn func() time.Time) *SuppressionWindow {
	if duration <= 0 {
		duration = DefaultSuppressionDuration
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &SuppressionWindow{
		duration: duration,
		nowFn:    nowFn,
		entries:  make(map[string]time.Time),
	}
}

func suppressionKey(vaultID, relPath string) string {
	norm := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/"), "/")
	return vaultID + "\x00" + norm
}

// Mark suppresses fsnotify events for (vaultID, relPath) for the configured window.
func (w *SuppressionWindow) Mark(vaultID, relPath string) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.entries[suppressionKey(vaultID, relPath)] = w.nowFn().Add(w.duration)
}

// IsSuppressed reports whether (vaultID, relPath) is currently inside its suppression window.
func (w *SuppressionWindow) IsSuppressed(vaultID, relPath string) bool {
	if w == nil {
		return false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	k := suppressionKey(vaultID, relPath)
	exp, ok := w.entries[k]
	if !ok {
		return false
	}
	if w.nowFn().After(exp) {
		delete(w.entries, k)
		return false
	}
	return true
}

// Sweep purges expired suppression entries.
func (w *SuppressionWindow) Sweep() {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	now := w.nowFn()
	for k, exp := range w.entries {
		if now.After(exp) {
			delete(w.entries, k)
		}
	}
}

// ResolveRequest is the payload for POST /api/v1/bindings/{id}/resolve.
type ResolveRequest struct {
	Policy          obsidianbind.ConflictPolicy `json:"policy,omitempty"`
	Paths           []string                    `json:"paths,omitempty"`
	AllowMassDelete bool                        `json:"allowMassDelete,omitempty"`
}

// EngineConfig configures SyncEngine thresholds and clock.
type EngineConfig struct {
	SuppressionDuration  time.Duration
	MassDeleteRatio      float64
	MassDeleteMinDeleted int
	Now                  func() time.Time
}

// DefaultEngineConfig returns production defaults for SyncEngine.
func DefaultEngineConfig() EngineConfig {
	return EngineConfig{
		SuppressionDuration:  DefaultSuppressionDuration,
		MassDeleteRatio:      DefaultMassDeleteRatio,
		MassDeleteMinDeleted: DefaultMassDeleteMinDeleted,
		Now:                  time.Now,
	}
}

// SyncContext carries all inputs required by a Strategy execution.
type SyncContext struct {
	Record        obsidianbind.BindingRecord
	Spec          obsidianbind.BindingSpec
	VaultRoot     string
	VaultReadOnly bool
	Adapter       obsidianbind.ObsidianPathAdapter
	Request       obsidianbind.SyncRequest
	Resolve       *ResolveRequest
	Suppression   *SuppressionWindow
	Config        EngineConfig
}

// Strategy defines the Strategy Pattern contract for syncing a binding.
type Strategy interface {
	Name() obsidianbind.SyncStrategy
	Execute(ctx context.Context, sc *SyncContext) (*obsidianbind.SyncResult, error)
}

// SyncEngine dispatches sync operations to the configured Strategy implementation.
type SyncEngine struct {
	cfg        EngineConfig
	strategies map[obsidianbind.SyncStrategy]Strategy
}

// NewSyncEngine builds a SyncEngine with all four built-in strategies registered.
func NewSyncEngine(cfg EngineConfig) *SyncEngine {
	if cfg.SuppressionDuration <= 0 {
		cfg.SuppressionDuration = DefaultSuppressionDuration
	}
	if cfg.MassDeleteRatio <= 0 || cfg.MassDeleteRatio > 1 {
		cfg.MassDeleteRatio = DefaultMassDeleteRatio
	}
	if cfg.MassDeleteMinDeleted <= 0 {
		cfg.MassDeleteMinDeleted = DefaultMassDeleteMinDeleted
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	e := &SyncEngine{
		cfg:        cfg,
		strategies: make(map[obsidianbind.SyncStrategy]Strategy, 4),
	}
	e.RegisterStrategy(&mirrorOneWayStrategy{})
	e.RegisterStrategy(&onDemandSnapshotStrategy{})
	e.RegisterStrategy(&symlinkBindStrategy{})
	e.RegisterStrategy(&bidirIncrementalStrategy{})
	return e
}

// RegisterStrategy registers or overrides a Strategy implementation.
func (e *SyncEngine) RegisterStrategy(st Strategy) {
	if st == nil {
		return
	}
	e.strategies[st.Name()] = st
}

// Execute runs the matching strategy for sc.Record.Strategy.
func (e *SyncEngine) Execute(ctx context.Context, sc *SyncContext) (*obsidianbind.SyncResult, error) {
	st, ok := e.strategies[sc.Record.Strategy]
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrStrategyUnknown, sc.Record.Strategy)
	}
	sc.Config = e.cfg
	started := e.cfg.Now().UTC()
	res, err := st.Execute(ctx, sc)
	finished := e.cfg.Now().UTC()
	if res == nil {
		res = &obsidianbind.SyncResult{
			BindingID: sc.Record.ID,
			DryRun:    sc.Request.DryRun,
		}
	}
	res.BindingID = sc.Record.ID
	res.DryRun = sc.Request.DryRun
	res.StartedAt = started
	res.FinishedAt = finished
	res.DurationMs = finished.Sub(started).Milliseconds()
	if err != nil {
		res.State = obsidianbind.StateError
		if res.ErrorMessage == "" {
			res.ErrorMessage = err.Error()
		}
		return res, err
	}
	if res.State == "" {
		res.State = obsidianbind.StateBound
	}
	return res, nil
}

// ---------------------------------------------------------------------------
// 1. mirror_one_way: 单向增量镜像 + .lwt-binding.json
// ---------------------------------------------------------------------------

type mirrorOneWayStrategy struct{}

func (s *mirrorOneWayStrategy) Name() obsidianbind.SyncStrategy {
	return obsidianbind.StrategyMirrorOneWay
}

func (s *mirrorOneWayStrategy) Execute(ctx context.Context, sc *SyncContext) (*obsidianbind.SyncResult, error) {
	if sc.Adapter == nil {
		return nil, ErrAdapterNotFound
	}
	if sc.VaultReadOnly {
		return nil, ErrVaultReadOnly
	}
	manifest, err := LoadManifest(sc.VaultRoot, sc.Record.TargetSubdir)
	if err != nil {
		return nil, err
	}
	manifest.BindingID = sc.Record.ID
	manifest.SourcePluginID = sc.Record.SourcePluginID
	manifest.SlotID = sc.Record.SlotID
	manifest.Strategy = sc.Record.Strategy

	sinceCursor := sc.Record.Cursor
	if sc.Request.ForceFull {
		sinceCursor = ""
	} else if sc.Request.SinceCursor != "" {
		sinceCursor = sc.Request.SinceCursor
	}

	entries, nextCursor, err := sc.Adapter.Scan(ctx, sc.Spec, sinceCursor)
	if err != nil {
		return nil, fmt.Errorf("scan source: %w", err)
	}

	res := &obsidianbind.SyncResult{
		BindingID: sc.Record.ID,
		State:     obsidianbind.StateBound,
		Cursor:    nextCursor,
	}

	for _, entry := range entries {
		relPath, normErr := normalizeEntryLogicalPath(entry.LogicalPath)
		if normErr != nil {
			return nil, fmt.Errorf("invalid entry path %q: %w", entry.LogicalPath, normErr)
		}
		fullRel := path.Join(sc.Record.TargetSubdir, relPath)

		if entry.Deleted {
			if !sc.Request.DryRun {
				_ = moveVaultFileToTrash(sc.VaultRoot, fullRel, sc.Config.Now())
			}
			if _, existed := manifest.Files[relPath]; existed {
				delete(manifest.Files, relPath)
				res.Deleted++
			}
			continue
		}

		content, renderErr := renderEntryContent(ctx, sc.Adapter, sc.Spec, entry)
		if renderErr != nil {
			return nil, fmt.Errorf("render %s: %w", relPath, renderErr)
		}
		hash := contentSHA256(content)
		prev, existed := manifest.Files[relPath]
		diskHash, diskExists := readVaultFileHash(sc.VaultRoot, fullRel)

		if existed && prev.BaseHash == hash && diskExists && diskHash == hash {
			res.Skipped++
			continue
		}

		if !sc.Request.DryRun {
			if _, _, wErr := security.WriteFileAtomicInVault(sc.VaultRoot, fullRel, content, 0o644); wErr != nil {
				return nil, fmt.Errorf("write %s: %w", fullRel, wErr)
			}
			sc.Suppression.Mark(sc.Record.VaultID, fullRel)
		}
		if existed || diskExists {
			res.Updated++
		} else {
			res.Added++
		}
		manifest.Files[relPath] = FileBaseline{
			SourceKey:  entry.SourceKey,
			BaseHash:   hash,
			SourceHash: hash,
			VaultHash:  hash,
			ModifiedAt: entry.ModifiedAt.UTC(),
		}
	}

	if nextCursor != "" {
		manifest.Cursor = nextCursor
	}
	manifest.UpdatedAt = sc.Config.Now().UTC()
	if !sc.Request.DryRun {
		if err := SaveManifest(sc.VaultRoot, sc.Record.TargetSubdir, manifest); err != nil {
			return nil, fmt.Errorf("save manifest: %w", err)
		}
	}
	return res, nil
}

// ---------------------------------------------------------------------------
// 2. on_demand_snapshot: 按需快照导出 (<subDir>/snapshots/<YYYYMMDD-HHMMSS>/)
// ---------------------------------------------------------------------------

type onDemandSnapshotStrategy struct{}

func (s *onDemandSnapshotStrategy) Name() obsidianbind.SyncStrategy {
	return obsidianbind.StrategyOnDemandSnapshot
}

func (s *onDemandSnapshotStrategy) Execute(ctx context.Context, sc *SyncContext) (*obsidianbind.SyncResult, error) {
	if sc.Adapter == nil {
		return nil, ErrAdapterNotFound
	}
	if sc.VaultReadOnly {
		return nil, ErrVaultReadOnly
	}
	manifest, err := LoadManifest(sc.VaultRoot, sc.Record.TargetSubdir)
	if err != nil {
		return nil, err
	}
	manifest.BindingID = sc.Record.ID
	manifest.SourcePluginID = sc.Record.SourcePluginID
	manifest.SlotID = sc.Record.SlotID
	manifest.Strategy = sc.Record.Strategy

	entries, nextCursor, err := sc.Adapter.Scan(ctx, sc.Spec, "")
	if err != nil {
		return nil, fmt.Errorf("scan source for snapshot: %w", err)
	}

	now := sc.Config.Now().UTC()
	snapName := now.Format("20060102-150405")
	snapRelDir := path.Join(sc.Record.TargetSubdir, "snapshots", snapName)
	// Ensure we never overwrite an existing snapshot folder.
	for suffix := 1; suffix <= 99; suffix++ {
		absCheck, _, err := security.ResolveInsideVault(sc.VaultRoot, snapRelDir)
		if err != nil {
			return nil, err
		}
		if _, statErr := os.Stat(absCheck); os.IsNotExist(statErr) {
			break
		}
		snapName = fmt.Sprintf("%s-%02d", now.Format("20060102-150405"), suffix)
		snapRelDir = path.Join(sc.Record.TargetSubdir, "snapshots", snapName)
	}

	res := &obsidianbind.SyncResult{
		BindingID: sc.Record.ID,
		State:     obsidianbind.StateBound,
		Cursor:    nextCursor,
	}

	for _, entry := range entries {
		if entry.Deleted {
			continue
		}
		relPath, normErr := normalizeEntryLogicalPath(entry.LogicalPath)
		if normErr != nil {
			return nil, fmt.Errorf("invalid entry path %q: %w", entry.LogicalPath, normErr)
		}
		content, renderErr := renderEntryContent(ctx, sc.Adapter, sc.Spec, entry)
		if renderErr != nil {
			return nil, fmt.Errorf("render %s: %w", relPath, renderErr)
		}
		fullRel := path.Join(snapRelDir, relPath)
		if !sc.Request.DryRun {
			if _, _, wErr := security.WriteFileAtomicInVault(sc.VaultRoot, fullRel, content, 0o644); wErr != nil {
				return nil, fmt.Errorf("write snapshot file %s: %w", fullRel, wErr)
			}
			sc.Suppression.Mark(sc.Record.VaultID, fullRel)
		}
		res.Added++
	}

	if nextCursor != "" {
		manifest.Cursor = nextCursor
	}
	manifest.Snapshots = append(manifest.Snapshots, snapName)
	manifest.UpdatedAt = now
	if !sc.Request.DryRun {
		if err := SaveManifest(sc.VaultRoot, sc.Record.TargetSubdir, manifest); err != nil {
			return nil, fmt.Errorf("save snapshot manifest: %w", err)
		}
	}
	return res, nil
}

// ---------------------------------------------------------------------------
// 3. symlink_bind: 安全软链挂载
// ---------------------------------------------------------------------------

type symlinkBindStrategy struct{}

func (s *symlinkBindStrategy) Name() obsidianbind.SyncStrategy {
	return obsidianbind.StrategySymlinkBind
}

func (s *symlinkBindStrategy) Execute(_ context.Context, sc *SyncContext) (*obsidianbind.SyncResult, error) {
	rawSrc, _ := sc.Spec.Options["sourceDir"].(string)
	rawSrc = strings.TrimSpace(rawSrc)
	if rawSrc == "" {
		return nil, fmt.Errorf("%w: options.sourceDir is required for symlink_bind", ErrInvalidSymlinkSrc)
	}
	cleanSrc := filepath.Clean(rawSrc)
	if !filepath.IsAbs(cleanSrc) {
		return nil, fmt.Errorf("%w: sourceDir must be an absolute path", ErrInvalidSymlinkSrc)
	}
	if security.IsRestrictedVaultRoot(cleanSrc) {
		return nil, fmt.Errorf("%w: restricted system path %q", ErrInvalidSymlinkSrc, cleanSrc)
	}
	realSrc, err := filepath.EvalSymlinks(cleanSrc)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidSymlinkSrc, err)
	}
	if security.IsRestrictedVaultRoot(realSrc) {
		return nil, fmt.Errorf("%w: resolved restricted system path %q", ErrInvalidSymlinkSrc, realSrc)
	}
	srcInfo, err := os.Stat(realSrc)
	if err != nil || !srcInfo.IsDir() {
		return nil, fmt.Errorf("%w: sourceDir must be an existing directory", ErrInvalidSymlinkSrc)
	}

	realRoot, err := filepath.EvalSymlinks(filepath.Clean(sc.VaultRoot))
	if err != nil {
		return nil, fmt.Errorf("vault root unavailable: %w", err)
	}
	// Reject linking a directory inside the vault or an ancestor of the vault to prevent cycles.
	if hasFSPathPrefix(realSrc, realRoot) || hasFSPathPrefix(realRoot, realSrc) {
		return nil, fmt.Errorf("%w: sourceDir overlaps with vault root", ErrInvalidSymlinkSrc)
	}

	targetAbs := filepath.Join(realRoot, filepath.FromSlash(sc.Record.TargetSubdir))
	if !hasFSPathPrefix(targetAbs, realRoot) {
		return nil, security.ErrPathEscape
	}

	res := &obsidianbind.SyncResult{
		BindingID: sc.Record.ID,
		State:     obsidianbind.StateBound,
	}

	if fi, lErr := os.Lstat(targetAbs); lErr == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			existingTarget, readErr := os.Readlink(targetAbs)
			if readErr == nil && filepath.Clean(existingTarget) == realSrc {
				res.Skipped++
				return res, nil
			}
			if !sc.Request.DryRun {
				if err := os.Remove(targetAbs); err != nil {
					return nil, fmt.Errorf("replace symlink: %w", err)
				}
				if err := os.Symlink(realSrc, targetAbs); err != nil {
					return nil, fmt.Errorf("create symlink: %w", err)
				}
			}
			res.Updated++
			return res, nil
		}
		return nil, fmt.Errorf("target path %q already exists and is not a symlink", sc.Record.TargetSubdir)
	} else if !os.IsNotExist(lErr) {
		return nil, lErr
	}

	if !sc.Request.DryRun {
		parentDir := filepath.Dir(targetAbs)
		if err := os.MkdirAll(parentDir, 0o755); err != nil {
			return nil, fmt.Errorf("create symlink parent dir: %w", err)
		}
		realParent, err := filepath.EvalSymlinks(parentDir)
		if err != nil || !hasFSPathPrefix(realParent, realRoot) {
			return nil, security.ErrPathEscape
		}
		if err := os.Symlink(realSrc, filepath.Join(realParent, filepath.Base(targetAbs))); err != nil {
			return nil, fmt.Errorf("create symlink: %w", err)
		}
	}
	res.Added++
	return res, nil
}

// ---------------------------------------------------------------------------
// 4. bidir_incremental: 双向增量同步 + 1.5s 抑制窗口 + >30% 防误删守卫 + 冲突策略
// ---------------------------------------------------------------------------

type bidirIncrementalStrategy struct{}

func (s *bidirIncrementalStrategy) Name() obsidianbind.SyncStrategy {
	return obsidianbind.StrategyBidirIncremental
}

type vaultFileSnapshot struct {
	Content []byte
	Hash    string
	ModTime time.Time
}

func (s *bidirIncrementalStrategy) Execute(ctx context.Context, sc *SyncContext) (*obsidianbind.SyncResult, error) {
	if sc.Adapter == nil {
		return nil, ErrAdapterNotFound
	}
	if !sc.Adapter.Capabilities().SupportsBiDir {
		return nil, ErrBiDirUnsupported
	}
	if sc.VaultReadOnly {
		return nil, ErrVaultReadOnly
	}

	manifest, err := LoadManifest(sc.VaultRoot, sc.Record.TargetSubdir)
	if err != nil {
		return nil, err
	}
	manifest.BindingID = sc.Record.ID
	manifest.SourcePluginID = sc.Record.SourcePluginID
	manifest.SlotID = sc.Record.SlotID
	manifest.Strategy = sc.Record.Strategy

	sinceCursor := sc.Record.Cursor
	if sc.Request.ForceFull || sc.Resolve != nil {
		sinceCursor = ""
	} else if sc.Request.SinceCursor != "" {
		sinceCursor = sc.Request.SinceCursor
	}

	entries, nextCursor, err := sc.Adapter.Scan(ctx, sc.Spec, sinceCursor)
	if err != nil {
		return nil, fmt.Errorf("scan source: %w", err)
	}

	type sourceItem struct {
		Entry   obsidianbind.SourceEntry
		Content []byte
		Hash    string
	}
	sourceMap := make(map[string]sourceItem, len(entries))
	for _, entry := range entries {
		relPath, normErr := normalizeEntryLogicalPath(entry.LogicalPath)
		if normErr != nil {
			return nil, fmt.Errorf("invalid entry path %q: %w", entry.LogicalPath, normErr)
		}
		if entry.Deleted {
			sourceMap[relPath] = sourceItem{Entry: entry}
			continue
		}
		content, renderErr := renderEntryContent(ctx, sc.Adapter, sc.Spec, entry)
		if renderErr != nil {
			return nil, fmt.Errorf("render %s: %w", relPath, renderErr)
		}
		sourceMap[relPath] = sourceItem{
			Entry:   entry,
			Content: content,
			Hash:    contentSHA256(content),
		}
	}

	vaultMap, err := scanVaultSubdir(sc.VaultRoot, sc.Record.TargetSubdir)
	if err != nil {
		return nil, fmt.Errorf("scan vault subdir: %w", err)
	}

	// Determine effective conflict policy (Resolve overrides record policy).
	policy := sc.Record.ConflictPolicy
	if !policy.Valid() {
		policy = obsidianbind.ConflictKeepBothRename
	}
	allowMassDelete := false
	resolvePathFilter := map[string]bool(nil)
	if sc.Resolve != nil {
		if sc.Resolve.Policy.Valid() {
			policy = sc.Resolve.Policy
		}
		allowMassDelete = sc.Resolve.AllowMassDelete
		if len(sc.Resolve.Paths) > 0 {
			resolvePathFilter = make(map[string]bool, len(sc.Resolve.Paths))
			for _, p := range sc.Resolve.Paths {
				if norm, nErr := normalizeEntryLogicalPath(p); nErr == nil {
					resolvePathFilter[norm] = true
				}
			}
		}
	}

	// Mass-delete guard: check if >30% of tracked baseline files are being deleted
	// on either side in a single sync cycle.
	isFullScan := sinceCursor == ""
	if !allowMassDelete && len(manifest.Files) > 0 {
		var srcDeleted, vaultDeleted []string
		for relPath := range manifest.Files {
			if si, ok := sourceMap[relPath]; ok && si.Entry.Deleted {
				srcDeleted = append(srcDeleted, relPath)
			} else if isFullScan && !ok {
				srcDeleted = append(srcDeleted, relPath)
			}
			if _, ok := vaultMap[relPath]; !ok {
				vaultDeleted = append(vaultDeleted, relPath)
			}
		}
		baselineCount := len(manifest.Files)
		srcRatio := float64(len(srcDeleted)) / float64(baselineCount)
		vaultRatio := float64(len(vaultDeleted)) / float64(baselineCount)
		minDel := sc.Config.MassDeleteMinDeleted
		ratioLimit := sc.Config.MassDeleteRatio

		if (len(srcDeleted) >= minDel && srcRatio > ratioLimit) ||
			(len(vaultDeleted) >= minDel && vaultRatio > ratioLimit) {
			now := sc.Config.Now().UTC()
			var conflicts []obsidianbind.ConflictItem
			seen := make(map[string]bool)
			addMassConflicts := func(paths []string, side string) {
				sort.Strings(paths)
				for _, p := range paths {
					if seen[p] {
						continue
					}
					seen[p] = true
					base := manifest.Files[p]
					conflicts = append(conflicts, obsidianbind.ConflictItem{
						Path:       p,
						SourceKey:  base.SourceKey,
						BaseHash:   base.BaseHash,
						Reason:     fmt.Sprintf("mass_delete_guard:%s", side),
						DetectedAt: now,
					})
				}
			}
			if len(srcDeleted) >= minDel && srcRatio > ratioLimit {
				addMassConflicts(srcDeleted, "source")
			}
			if len(vaultDeleted) >= minDel && vaultRatio > ratioLimit {
				addMassConflicts(vaultDeleted, "vault")
			}
			return &obsidianbind.SyncResult{
				BindingID:    sc.Record.ID,
				State:        obsidianbind.StateConflict,
				Conflicts:    conflicts,
				ErrorCode:    "MASS_DELETE_GUARD",
				ErrorMessage: fmt.Sprintf("mass delete guard triggered (>%.0f%% of %d tracked files)", ratioLimit*100, baselineCount),
			}, nil
		}
	}

	// Collect union of all paths across baseline, source, and vault.
	allPathsSet := make(map[string]struct{}, len(manifest.Files)+len(sourceMap)+len(vaultMap))
	for p := range manifest.Files {
		allPathsSet[p] = struct{}{}
	}
	for p := range sourceMap {
		allPathsSet[p] = struct{}{}
	}
	for p := range vaultMap {
		allPathsSet[p] = struct{}{}
	}
	allPaths := make([]string, 0, len(allPathsSet))
	for p := range allPathsSet {
		allPaths = append(allPaths, p)
	}
	sort.Strings(allPaths)

	res := &obsidianbind.SyncResult{
		BindingID: sc.Record.ID,
		State:     obsidianbind.StateBound,
		Cursor:    nextCursor,
	}
	now := sc.Config.Now().UTC()

	for _, relPath := range allPaths {
		if resolvePathFilter != nil && !resolvePathFilter[relPath] {
			continue
		}
		base, hasBase := manifest.Files[relPath]
		src, hasSrcEntry := sourceMap[relPath]
		vaultFile, hasVault := vaultMap[relPath]

		srcDeleted := hasSrcEntry && src.Entry.Deleted
		if !hasSrcEntry && hasBase && isFullScan {
			srcDeleted = true
		}
		srcPresent := hasSrcEntry && !src.Entry.Deleted
		fullRel := path.Join(sc.Record.TargetSubdir, relPath)

		// Case A: Source deleted a previously tracked file.
		if srcDeleted {
			if !hasVault {
				delete(manifest.Files, relPath)
				res.Skipped++
				continue
			}
			// If Vault wasn't modified since baseline, propagate deletion to Vault.
			if !hasBase || vaultFile.Hash == base.BaseHash {
				if !sc.Request.DryRun {
					_ = moveVaultFileToTrash(sc.VaultRoot, fullRel, now)
				}
				delete(manifest.Files, relPath)
				res.Deleted++
				continue
			}
			// Source deleted, Vault modified -> conflict.
			if policy == obsidianbind.ConflictSourceWins {
				if !sc.Request.DryRun {
					_ = moveVaultFileToTrash(sc.VaultRoot, fullRel, now)
				}
				delete(manifest.Files, relPath)
				res.Deleted++
			} else if policy == obsidianbind.ConflictObsidianWins {
				if !sc.Request.DryRun {
					if err := sc.Adapter.ApplyBack(ctx, sc.Spec, relPath, vaultFile.Content, base.BaseHash); err != nil {
						return nil, fmt.Errorf("apply-back %s: %w", relPath, err)
					}
				}
				manifest.Files[relPath] = FileBaseline{
					SourceKey:  base.SourceKey,
					BaseHash:   vaultFile.Hash,
					SourceHash: vaultFile.Hash,
					VaultHash:  vaultFile.Hash,
					ModifiedAt: vaultFile.ModTime.UTC(),
				}
				res.AppliedBack++
			} else {
				res.Conflicts = append(res.Conflicts, obsidianbind.ConflictItem{
					Path:       relPath,
					SourceKey:  base.SourceKey,
					BaseHash:   base.BaseHash,
					VaultHash:  vaultFile.Hash,
					Reason:     "delete_modify_conflict",
					DetectedAt: now,
				})
				res.State = obsidianbind.StateConflict
			}
			continue
		}

		// Case B: File exists only on Source (new or updated since cursor, Vault missing).
		if srcPresent && !hasVault {
			if hasBase && src.Hash == base.BaseHash {
				// Vault deleted it while Source remained unchanged -> remove from baseline.
				delete(manifest.Files, relPath)
				res.Deleted++
				continue
			}
			if !sc.Request.DryRun {
				if _, _, wErr := security.WriteFileAtomicInVault(sc.VaultRoot, fullRel, src.Content, 0o644); wErr != nil {
					return nil, fmt.Errorf("write %s: %w", fullRel, wErr)
				}
				sc.Suppression.Mark(sc.Record.VaultID, fullRel)
			}
			manifest.Files[relPath] = FileBaseline{
				SourceKey:  src.Entry.SourceKey,
				BaseHash:   src.Hash,
				SourceHash: src.Hash,
				VaultHash:  src.Hash,
				ModifiedAt: src.Entry.ModifiedAt.UTC(),
			}
			res.Added++
			continue
		}

		// Case C: File exists only in Vault (not in this source scan).
		if !srcPresent && hasVault {
			if hasBase && vaultFile.Hash == base.BaseHash {
				res.Skipped++
				continue
			}
			// Vault created or modified this file -> apply back to source.
			if !sc.Request.DryRun {
				if err := sc.Adapter.ApplyBack(ctx, sc.Spec, relPath, vaultFile.Content, base.BaseHash); err != nil {
					return nil, fmt.Errorf("apply-back %s: %w", relPath, err)
				}
			}
			manifest.Files[relPath] = FileBaseline{
				SourceKey:  base.SourceKey,
				BaseHash:   vaultFile.Hash,
				SourceHash: vaultFile.Hash,
				VaultHash:  vaultFile.Hash,
				ModifiedAt: vaultFile.ModTime.UTC(),
			}
			res.AppliedBack++
			continue
		}

		// Case D: Both Source and Vault have the file.
		if srcPresent && hasVault {
			if src.Hash == vaultFile.Hash {
				manifest.Files[relPath] = FileBaseline{
					SourceKey:  src.Entry.SourceKey,
					BaseHash:   src.Hash,
					SourceHash: src.Hash,
					VaultHash:  vaultFile.Hash,
					ModifiedAt: now,
				}
				res.Skipped++
				continue
			}

			srcChanged := !hasBase || src.Hash != base.BaseHash
			vaultChanged := !hasBase || vaultFile.Hash != base.BaseHash

			// Only source changed -> write to Vault.
			if srcChanged && !vaultChanged {
				if !sc.Request.DryRun {
					if _, _, wErr := security.WriteFileAtomicInVault(sc.VaultRoot, fullRel, src.Content, 0o644); wErr != nil {
						return nil, fmt.Errorf("write %s: %w", fullRel, wErr)
					}
					sc.Suppression.Mark(sc.Record.VaultID, fullRel)
				}
				manifest.Files[relPath] = FileBaseline{
					SourceKey:  src.Entry.SourceKey,
					BaseHash:   src.Hash,
					SourceHash: src.Hash,
					VaultHash:  src.Hash,
					ModifiedAt: src.Entry.ModifiedAt.UTC(),
				}
				res.Updated++
				continue
			}

			// Only vault changed -> apply back to source.
			if vaultChanged && !srcChanged {
				if !sc.Request.DryRun {
					if err := sc.Adapter.ApplyBack(ctx, sc.Spec, relPath, vaultFile.Content, base.BaseHash); err != nil {
						return nil, fmt.Errorf("apply-back %s: %w", relPath, err)
					}
				}
				manifest.Files[relPath] = FileBaseline{
					SourceKey:  src.Entry.SourceKey,
					BaseHash:   vaultFile.Hash,
					SourceHash: vaultFile.Hash,
					VaultHash:  vaultFile.Hash,
					ModifiedAt: vaultFile.ModTime.UTC(),
				}
				res.AppliedBack++
				continue
			}

			// Three-way conflict: both source and vault diverged from baseline.
			switch policy {
			case obsidianbind.ConflictKeepBothRename:
				conflictCopyRel := makeConflictCopyPath(relPath, now)
				conflictFullRel := path.Join(sc.Record.TargetSubdir, conflictCopyRel)
				if !sc.Request.DryRun {
					if _, _, wErr := security.WriteFileAtomicInVault(sc.VaultRoot, conflictFullRel, vaultFile.Content, 0o644); wErr != nil {
						return nil, fmt.Errorf("write conflict copy %s: %w", conflictFullRel, wErr)
					}
					sc.Suppression.Mark(sc.Record.VaultID, conflictFullRel)
					if _, _, wErr := security.WriteFileAtomicInVault(sc.VaultRoot, fullRel, src.Content, 0o644); wErr != nil {
						return nil, fmt.Errorf("write source %s: %w", fullRel, wErr)
					}
					sc.Suppression.Mark(sc.Record.VaultID, fullRel)
				}
				manifest.Files[relPath] = FileBaseline{
					SourceKey:  src.Entry.SourceKey,
					BaseHash:   src.Hash,
					SourceHash: src.Hash,
					VaultHash:  src.Hash,
					ModifiedAt: now,
				}
				res.Updated++
				res.Conflicts = append(res.Conflicts, obsidianbind.ConflictItem{
					Path:             relPath,
					SourceKey:        src.Entry.SourceKey,
					BaseHash:         base.BaseHash,
					SourceHash:       src.Hash,
					VaultHash:        vaultFile.Hash,
					Reason:           "three_way_conflict_renamed",
					ConflictCopyPath: conflictCopyRel,
					DetectedAt:       now,
				})

			case obsidianbind.ConflictSourceWins:
				if !sc.Request.DryRun {
					_ = copyVaultFileToTrash(sc.VaultRoot, fullRel, vaultFile.Content, now)
					if _, _, wErr := security.WriteFileAtomicInVault(sc.VaultRoot, fullRel, src.Content, 0o644); wErr != nil {
						return nil, fmt.Errorf("write source_wins %s: %w", fullRel, wErr)
					}
					sc.Suppression.Mark(sc.Record.VaultID, fullRel)
				}
				manifest.Files[relPath] = FileBaseline{
					SourceKey:  src.Entry.SourceKey,
					BaseHash:   src.Hash,
					SourceHash: src.Hash,
					VaultHash:  src.Hash,
					ModifiedAt: now,
				}
				res.Updated++

			case obsidianbind.ConflictObsidianWins:
				if !sc.Request.DryRun {
					if err := sc.Adapter.ApplyBack(ctx, sc.Spec, relPath, vaultFile.Content, src.Hash); err != nil {
						return nil, fmt.Errorf("apply-back obsidian_wins %s: %w", relPath, err)
					}
				}
				manifest.Files[relPath] = FileBaseline{
					SourceKey:  src.Entry.SourceKey,
					BaseHash:   vaultFile.Hash,
					SourceHash: vaultFile.Hash,
					VaultHash:  vaultFile.Hash,
					ModifiedAt: now,
				}
				res.AppliedBack++

			case obsidianbind.ConflictManual:
				res.Conflicts = append(res.Conflicts, obsidianbind.ConflictItem{
					Path:       relPath,
					SourceKey:  src.Entry.SourceKey,
					BaseHash:   base.BaseHash,
					SourceHash: src.Hash,
					VaultHash:  vaultFile.Hash,
					Reason:     "three_way_conflict",
					DetectedAt: now,
				})
				res.State = obsidianbind.StateConflict
			}
		}
	}

	if nextCursor != "" {
		manifest.Cursor = nextCursor
	}
	manifest.UpdatedAt = now
	if !sc.Request.DryRun {
		if err := SaveManifest(sc.VaultRoot, sc.Record.TargetSubdir, manifest); err != nil {
			return nil, fmt.Errorf("save manifest: %w", err)
		}
	}
	return res, nil
}

// ---------------------------------------------------------------------------
// Default Broker-backed Adapter (calls source plugin via LWT PluginInvokeClient)
// ---------------------------------------------------------------------------

// BrokerAdapter implements ObsidianPathAdapter by invoking a source plugin's
// /api/v1/obsidian-binding/* endpoints through LWT's PluginInvokeClient.
type BrokerAdapter struct {
	client *lwtkit.PluginInvokeClient
}

// NewBrokerAdapter creates a BrokerAdapter from the given client (or env defaults if nil).
func NewBrokerAdapter(client *lwtkit.PluginInvokeClient) *BrokerAdapter {
	if client == nil {
		client = lwtkit.NewPluginInvokeClientFromEnv("obsidian-vault")
	}
	return &BrokerAdapter{client: client}
}

func (a *BrokerAdapter) Type() string { return "broker-default" }

func (a *BrokerAdapter) Capabilities() obsidianbind.AdapterCapabilities {
	return obsidianbind.AdapterCapabilities{
		SupportsBiDir:         true,
		SupportsAssets:        true,
		DefaultConflictPolicy: obsidianbind.ConflictKeepBothRename,
		SupportedStrategies: []obsidianbind.SyncStrategy{
			obsidianbind.StrategyMirrorOneWay,
			obsidianbind.StrategyBidirIncremental,
			obsidianbind.StrategyOnDemandSnapshot,
			obsidianbind.StrategySymlinkBind,
		},
	}
}

func (a *BrokerAdapter) ValidateSource(ctx context.Context, spec obsidianbind.BindingSpec) error {
	var manifest obsidianbind.PluginExportSpec
	if _, err := a.client.InvokeJSON(ctx, spec.SourcePluginID, "/api/v1/obsidian-binding/manifest", nil, &manifest, &lwtkit.InvokeOptions{
		Method: "GET",
	}); err != nil {
		return fmt.Errorf("validate source plugin %s: %w", spec.SourcePluginID, err)
	}
	if len(manifest.Slots) == 0 {
		return nil
	}
	for _, slot := range manifest.Slots {
		if slot.SlotID == spec.SlotID {
			return nil
		}
	}
	return fmt.Errorf("slot %q not found in source plugin %q manifest", spec.SlotID, spec.SourcePluginID)
}

func (a *BrokerAdapter) Scan(ctx context.Context, spec obsidianbind.BindingSpec, sinceCursor string) ([]obsidianbind.SourceEntry, string, error) {
	req := obsidianbind.PullDiffRequest{
		SlotID:      spec.SlotID,
		SinceCursor: sinceCursor,
	}
	var resp obsidianbind.PullDiffResponse
	if _, err := a.client.InvokeJSON(ctx, spec.SourcePluginID, "/api/v1/obsidian-binding/pull-diff", req, &resp, &lwtkit.InvokeOptions{
		Method: "POST",
	}); err != nil {
		return nil, "", fmt.Errorf("pull-diff from %s: %w", spec.SourcePluginID, err)
	}
	return resp.Entries, resp.NextCursor, nil
}

func (a *BrokerAdapter) RenderMarkdown(_ context.Context, _ obsidianbind.BindingSpec, entry obsidianbind.SourceEntry) ([]byte, error) {
	return []byte(entry.Content), nil
}

func (a *BrokerAdapter) ApplyBack(ctx context.Context, spec obsidianbind.BindingSpec, relPath string, content []byte, baseHash string) error {
	req := obsidianbind.ApplyBackRequest{
		SlotID:           spec.SlotID,
		LogicalPath:      relPath,
		Content:          string(content),
		ExpectedBaseHash: baseHash,
	}
	var resp obsidianbind.ApplyBackResponse
	if _, err := a.client.InvokeJSON(ctx, spec.SourcePluginID, "/api/v1/obsidian-binding/apply-back", req, &resp, &lwtkit.InvokeOptions{
		Method: "POST",
	}); err != nil {
		return fmt.Errorf("apply-back to %s: %w", spec.SourcePluginID, err)
	}
	if !resp.OK {
		if resp.Conflict {
			return fmt.Errorf("source apply-back conflict: %s", resp.Message)
		}
		return fmt.Errorf("source apply-back rejected: %s", resp.Message)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

func renderEntryContent(ctx context.Context, adapter obsidianbind.ObsidianPathAdapter, spec obsidianbind.BindingSpec, entry obsidianbind.SourceEntry) ([]byte, error) {
	if adapter != nil {
		data, err := adapter.RenderMarkdown(ctx, spec, entry)
		if err != nil {
			return nil, err
		}
		if data != nil {
			return data, nil
		}
	}
	return []byte(entry.Content), nil
}

func contentSHA256(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func normalizeEntryLogicalPath(raw string) (string, error) {
	norm, err := security.NormalizeRelPath(raw)
	if err != nil {
		return "", err
	}
	if norm == "" {
		return "", security.ErrInvalidPath
	}
	if security.IsProtectedSystemPath(norm) || security.IsTrashPath(norm) {
		return "", security.ErrSystemProtected
	}
	return norm, nil
}

func readVaultFileHash(vaultRoot, fullRel string) (string, bool) {
	abs, _, err := security.ResolveInsideVault(vaultRoot, fullRel)
	if err != nil {
		return "", false
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return "", false
	}
	return contentSHA256(data), true
}

func scanVaultSubdir(vaultRoot, targetSubdir string) (map[string]vaultFileSnapshot, error) {
	out := make(map[string]vaultFileSnapshot)
	absSubdir, _, err := security.ResolveInsideVault(vaultRoot, targetSubdir)
	if err != nil {
		return nil, err
	}
	if _, statErr := os.Stat(absSubdir); os.IsNotExist(statErr) {
		return out, nil
	}
	err = filepath.WalkDir(absSubdir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == absSubdir {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			lower := strings.ToLower(name)
			if lower == ".obsidian" || lower == ".git" || lower == ".trash" || lower == "snapshots" {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if name == obsidianbind.BindingMetadataFile || isConflictCopyName(name) {
			return nil
		}
		relFS, err := filepath.Rel(absSubdir, p)
		if err != nil {
			return nil
		}
		relPosix := filepath.ToSlash(relFS)
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		info, err := d.Info()
		var modTime time.Time
		if err == nil {
			modTime = info.ModTime().UTC()
		}
		out[relPosix] = vaultFileSnapshot{
			Content: data,
			Hash:    contentSHA256(data),
			ModTime: modTime,
		}
		return nil
	})
	return out, err
}

func isConflictCopyName(name string) bool {
	return strings.Contains(name, ".conflict-")
}

func makeConflictCopyPath(relPath string, now time.Time) string {
	ext := path.Ext(relPath)
	stem := strings.TrimSuffix(relPath, ext)
	return fmt.Sprintf("%s.conflict-%s%s", stem, now.UTC().Format("20060102-150405"), ext)
}

func moveVaultFileToTrash(vaultRoot, fullRel string, now time.Time) error {
	abs, _, err := security.ResolveInsideVault(vaultRoot, fullRel)
	if err != nil {
		return err
	}
	if _, statErr := os.Stat(abs); os.IsNotExist(statErr) {
		return nil
	}
	trashRel := path.Join(".trash", fmt.Sprintf("%s-%s", now.UTC().Format("20060102-150405"), path.Base(fullRel)))
	trashAbs, _, err := security.ResolveInsideVault(vaultRoot, trashRel)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(trashAbs), 0o755); err != nil {
		return err
	}
	return os.Rename(abs, trashAbs)
}

func copyVaultFileToTrash(vaultRoot, fullRel string, content []byte, now time.Time) error {
	trashRel := path.Join(".trash", fmt.Sprintf("%s-%s", now.UTC().Format("20060102-150405"), path.Base(fullRel)))
	_, _, err := security.WriteFileAtomicInVault(vaultRoot, trashRel, content, 0o644)
	return err
}

func hasFSPathPrefix(target, root string) bool {
	ct := filepath.Clean(target)
	cr := filepath.Clean(root)
	if ct == cr {
		return true
	}
	if cr == string(os.PathSeparator) {
		return strings.HasPrefix(ct, cr)
	}
	return strings.HasPrefix(ct, cr+string(os.PathSeparator))
}
