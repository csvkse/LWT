package binding

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
	"lwt/shared/lwtkit/obsidianbind"
)

const bindingsFileName = "bindings.json"

var (
	ErrBindingNotFound     = errors.New("binding not found")
	ErrVaultNotFound       = errors.New("vault not found")
	ErrVaultReadOnly       = errors.New("vault is read-only")
	ErrSubdirOverlap       = errors.New("targetSubdir overlaps with an existing binding in the same vault")
	ErrIdempotencyConflict = errors.New("idempotencyKey already bound with different parameters")
	ErrInvalidRequest      = errors.New("invalid binding request")
	ErrAdapterNotFound     = errors.New("binding adapter not found")
	ErrInvalidCleanupMode  = errors.New("cleanupMode must be keep_files or trash_files")
)

// VaultProvider abstracts Vault lookup and optional reindexing for Registry.
type VaultProvider interface {
	GetVault(id string) (model.Vault, error)
	ReindexVault(id string) error
}

// RegistryOption customizes a Registry instance.
type RegistryOption func(*Registry)

// WithEngineConfig overrides SyncEngine thresholds/clock.
func WithEngineConfig(cfg EngineConfig) RegistryOption {
	return func(r *Registry) {
		r.engine = NewSyncEngine(cfg)
		r.suppression = NewSuppressionWindow(cfg.SuppressionDuration, cfg.Now)
		if cfg.Now != nil {
			r.nowFn = cfg.Now
		}
	}
}

// WithDefaultAdapter sets the fallback adapter when no adapterType-specific adapter is registered.
func WithDefaultAdapter(adapter obsidianbind.ObsidianPathAdapter) RegistryOption {
	return func(r *Registry) {
		r.defaultAdapter = adapter
	}
}

// WithClock overrides the clock used for timestamps and suppression windows.
func WithClock(nowFn func() time.Time) RegistryOption {
	return func(r *Registry) {
		if nowFn != nil {
			r.nowFn = nowFn
			r.suppression = NewSuppressionWindow(r.engine.cfg.SuppressionDuration, nowFn)
			r.engine.cfg.Now = nowFn
		}
	}
}

// Registry manages persisted BindingRecords, BindingFSM instances, adapters, and sync execution.
type Registry struct {
	mu             sync.RWMutex
	stateDir       string
	vaults         VaultProvider
	records        map[string]*obsidianbind.BindingRecord
	options        map[string]map[string]any // bindingId -> BindRequest.Options
	fsms           map[string]*BindingFSM
	lastResults    map[string]*obsidianbind.SyncResult
	adapters       map[string]obsidianbind.ObsidianPathAdapter
	defaultAdapter obsidianbind.ObsidianPathAdapter
	engine         *SyncEngine
	suppression    *SuppressionWindow
	nowFn          func() time.Time

	opLocksMu sync.Mutex
	opLocks   map[string]*sync.Mutex
}

// NewRegistry initializes the Registry, loads {stateDir}/bindings.json, and recovers any
// crash-interrupted transient states (VALIDATING/BINDING/SYNCING/UNBINDING) to DRIFTED.
func NewRegistry(stateDir string, vaults VaultProvider, opts ...RegistryOption) (*Registry, error) {
	if strings.TrimSpace(stateDir) == "" {
		return nil, fmt.Errorf("%w: stateDir is required", ErrInvalidRequest)
	}
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, err
	}
	cfg := DefaultEngineConfig()
	r := &Registry{
		stateDir:       stateDir,
		vaults:         vaults,
		records:        make(map[string]*obsidianbind.BindingRecord),
		options:        make(map[string]map[string]any),
		fsms:           make(map[string]*BindingFSM),
		lastResults:    make(map[string]*obsidianbind.SyncResult),
		adapters:       make(map[string]obsidianbind.ObsidianPathAdapter),
		defaultAdapter: NewBrokerAdapter(nil),
		engine:         NewSyncEngine(cfg),
		suppression:    NewSuppressionWindow(cfg.SuppressionDuration, cfg.Now),
		nowFn:          cfg.Now,
		opLocks:        make(map[string]*sync.Mutex),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(r)
		}
	}
	if err := r.loadAndRecover(); err != nil {
		return nil, err
	}
	return r, nil
}

// RegisterAdapter registers a source adapter by its Type() identifier.
func (r *Registry) RegisterAdapter(adapter obsidianbind.ObsidianPathAdapter) {
	if adapter == nil || strings.TrimSpace(adapter.Type()) == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.adapters[adapter.Type()] = adapter
}

// Suppression returns the 1.5s self-write loop suppression window.
func (r *Registry) Suppression() *SuppressionWindow {
	return r.suppression
}

// IsSuppressed reports whether a Vault file path is currently within the 1.5s self-write suppression window.
func (r *Registry) IsSuppressed(vaultID, relPath string) bool {
	return r.suppression.IsSuppressed(vaultID, relPath)
}

// List returns all registered bindings, optionally filtered by sourcePluginID.
func (r *Registry) List(sourcePluginID string) []obsidianbind.BindingRecord {
	r.mu.RLock()
	defer r.mu.RUnlock()
	filter := strings.TrimSpace(sourcePluginID)
	out := make([]obsidianbind.BindingRecord, 0, len(r.records))
	for _, rec := range r.records {
		if filter != "" && rec.SourcePluginID != filter {
			continue
		}
		out = append(out, cloneBindingRecord(*rec))
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// Get returns a single binding record by ID.
func (r *Registry) Get(id string) (obsidianbind.BindingRecord, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	rec, ok := r.records[id]
	if !ok {
		return obsidianbind.BindingRecord{}, false
	}
	return cloneBindingRecord(*rec), true
}

// GetStatus returns the live BindingStatusResponse for a binding ID.
func (r *Registry) GetStatus(id string) (obsidianbind.BindingStatusResponse, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	rec, ok := r.records[id]
	if !ok {
		return obsidianbind.BindingStatusResponse{}, ErrBindingNotFound
	}
	copyRec := cloneBindingRecord(*rec)
	var lastRes *obsidianbind.SyncResult
	if lr, ok := r.lastResults[id]; ok && lr != nil {
		cp := *lr
		lastRes = &cp
	}
	return obsidianbind.BindingStatusResponse{
		Binding:         copyRec,
		Healthy:         copyRec.State == obsidianbind.StateBound || copyRec.State == obsidianbind.StateSyncing,
		ActiveConflicts: len(copyRec.Conflicts),
		LastResult:      lastRes,
	}, nil
}

// Bind validates and creates a new plugin-to-Obsidian binding with idempotency and overlap protection.
func (r *Registry) Bind(ctx context.Context, req obsidianbind.BindRequest) (obsidianbind.BindResponse, error) {
	if err := req.Validate(); err != nil {
		return obsidianbind.BindResponse{}, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	normSubdir, err := obsidianbind.NormalizeSubdir(req.TargetSubdir)
	if err != nil {
		return obsidianbind.BindResponse{}, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	policy := req.ConflictPolicy
	if policy == "" {
		policy = obsidianbind.ConflictKeepBothRename
	}
	adapterType := strings.TrimSpace(req.AdapterType)
	if adapterType == "" {
		adapterType = req.SourcePluginID
	}

	// Step 1: Under write lock, check idempotencyKey, vault existence, and subdir overlap.
	r.mu.Lock()
	if key := strings.TrimSpace(req.IdempotencyKey); key != "" {
		for _, existing := range r.records {
			if existing.State == obsidianbind.StateUnbound {
				continue
			}
			if existing.IdempotencyKey == key {
				same := existing.SourcePluginID == req.SourcePluginID &&
					existing.SlotID == req.SlotID &&
					existing.VaultID == req.VaultID &&
					existing.TargetSubdir == normSubdir
				cp := cloneBindingRecord(*existing)
				r.mu.Unlock()
				if !same {
					return obsidianbind.BindResponse{}, ErrIdempotencyConflict
				}
				return obsidianbind.BindResponse{
					OK:            true,
					IdempotentHit: true,
					Binding:       cp,
				}, nil
			}
		}
	}

	if r.vaults == nil {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, ErrVaultNotFound
	}
	vault, vErr := r.vaults.GetVault(req.VaultID)
	if vErr != nil {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, fmt.Errorf("%w: %s", ErrVaultNotFound, req.VaultID)
	}
	if vault.ReadOnly && req.Strategy != obsidianbind.StrategySymlinkBind {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, ErrVaultReadOnly
	}

	for _, existing := range r.records {
		if existing.State == obsidianbind.StateUnbound || existing.VaultID != req.VaultID {
			continue
		}
		if obsidianbind.SubdirsOverlap(existing.TargetSubdir, normSubdir) {
			r.mu.Unlock()
			return obsidianbind.BindResponse{}, fmt.Errorf("%w: %q conflicts with %q (binding %s)",
				ErrSubdirOverlap, normSubdir, existing.TargetSubdir, existing.ID)
		}
	}

	now := r.nowFn().UTC()
	id := generateBindingID()
	fsm := NewFSM(obsidianbind.StateUnbound, FSMConfig{Now: r.nowFn})
	if _, err := fsm.Trigger(EventBindRequest, "bind_request"); err != nil {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, err
	}

	rec := &obsidianbind.BindingRecord{
		ID:             id,
		IdempotencyKey: strings.TrimSpace(req.IdempotencyKey),
		SourcePluginID: req.SourcePluginID,
		SlotID:         req.SlotID,
		AdapterType:    adapterType,
		VaultID:        req.VaultID,
		TargetSubdir:   normSubdir,
		Strategy:       req.Strategy,
		ConflictPolicy: policy,
		WithFolderNote: req.WithFolderNote,
		State:          fsm.State(), // VALIDATING
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	adapter := r.resolveAdapterLocked(adapterType)
	// Reserve record while validating to block concurrent overlapping binds.
	r.records[id] = rec
	r.fsms[id] = fsm
	if len(req.Options) > 0 {
		optCopy := make(map[string]any, len(req.Options))
		for k, v := range req.Options {
			optCopy[k] = v
		}
		r.options[id] = optCopy
	}
	r.mu.Unlock()

	spec := r.buildSpec(*rec, req.Options)

	// Step 2: Validate source adapter (skipped for symlink_bind when sourceDir is provided directly).
	if req.Strategy != obsidianbind.StrategySymlinkBind && adapter != nil {
		if req.Strategy.IsBiDir() && !adapter.Capabilities().SupportsBiDir {
			r.abortBindValidation(id, fsm, "bidir_unsupported")
			return obsidianbind.BindResponse{}, ErrBiDirUnsupported
		}
		if err := adapter.ValidateSource(ctx, spec); err != nil {
			r.abortBindValidation(id, fsm, err.Error())
			return obsidianbind.BindResponse{}, fmt.Errorf("validate source failed: %w", err)
		}
	}

	// Step 3: VALIDATING -> BINDING and persist to bindings.json.
	r.mu.Lock()
	if _, err := fsm.Trigger(EventValidateOK, "validate_ok"); err != nil {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, err
	}
	rec.State = fsm.State() // BINDING
	rec.UpdatedAt = r.nowFn().UTC()
	if err := r.persistLocked(); err != nil {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, err
	}
	r.mu.Unlock()

	// Step 4: Initialize target directory / manifest (or symlink for symlink_bind).
	if req.Strategy == obsidianbind.StrategySymlinkBind {
		sc := &SyncContext{
			Record:        *rec,
			Spec:          spec,
			VaultRoot:     vault.RootPath,
			VaultReadOnly: vault.ReadOnly,
			Adapter:       adapter,
			Suppression:   r.suppression,
		}
		if _, err := r.engine.Execute(ctx, sc); err != nil {
			r.failBindInit(id, fsm, err)
			return obsidianbind.BindResponse{}, err
		}
	} else {
		absDir, _, err := security.ResolveInsideVault(vault.RootPath, normSubdir)
		if err != nil {
			r.failBindInit(id, fsm, err)
			return obsidianbind.BindResponse{}, err
		}
		if err := os.MkdirAll(absDir, 0o755); err != nil {
			r.failBindInit(id, fsm, err)
			return obsidianbind.BindResponse{}, err
		}
		manifest := &BindingManifest{
			SchemaVersion:  obsidianbind.SchemaVersion,
			BindingID:      rec.ID,
			SourcePluginID: rec.SourcePluginID,
			SlotID:         rec.SlotID,
			Strategy:       rec.Strategy,
			UpdatedAt:      r.nowFn().UTC(),
			Files:          make(map[string]FileBaseline),
		}
		if err := SaveManifest(vault.RootPath, normSubdir, manifest); err != nil {
			r.failBindInit(id, fsm, err)
			return obsidianbind.BindResponse{}, err
		}
	}

	// Step 5: Either transition BINDING -> SYNCING (initialSync=true) or BINDING -> BOUND.
	if req.InitialSync && req.Strategy != obsidianbind.StrategySymlinkBind {
		r.mu.Lock()
		if _, err := fsm.Trigger(EventInitOKWithSync, "initial_sync"); err != nil {
			r.mu.Unlock()
			return obsidianbind.BindResponse{}, err
		}
		rec.State = fsm.State() // SYNCING
		rec.UpdatedAt = r.nowFn().UTC()
		_ = r.persistLocked()
		r.mu.Unlock()

		syncRes, syncErr := r.runSyncLocked(ctx, id, obsidianbind.SyncRequest{BindingID: id, Trigger: "initial"}, nil)
		finalRec, _ := r.Get(id)
		if syncErr != nil {
			return obsidianbind.BindResponse{
				OK:          false,
				Binding:     finalRec,
				InitialSync: &syncRes,
			}, syncErr
		}
		return obsidianbind.BindResponse{
			OK:          true,
			Binding:     finalRec,
			InitialSync: &syncRes,
		}, nil
	}

	r.mu.Lock()
	if _, err := fsm.Trigger(EventInitOK, "init_ok"); err != nil {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, err
	}
	rec.State = fsm.State() // BOUND
	rec.UpdatedAt = r.nowFn().UTC()
	if err := r.persistLocked(); err != nil {
		r.mu.Unlock()
		return obsidianbind.BindResponse{}, err
	}
	cp := cloneBindingRecord(*rec)
	r.mu.Unlock()

	return obsidianbind.BindResponse{
		OK:      true,
		Binding: cp,
	}, nil
}

// Sync triggers a synchronization pass for the given binding ID.
func (r *Registry) Sync(ctx context.Context, id string, req obsidianbind.SyncRequest) (obsidianbind.SyncResult, error) {
	lock := r.getOpLock(id)
	lock.Lock()
	defer lock.Unlock()

	r.mu.Lock()
	rec, ok := r.records[id]
	fsm := r.fsms[id]
	if !ok || fsm == nil {
		r.mu.Unlock()
		return obsidianbind.SyncResult{}, ErrBindingNotFound
	}
	// Allow manual recovery from ERROR via VALIDATING -> BINDING -> SYNCING.
	if fsm.State() == obsidianbind.StateError {
		if _, err := fsm.Trigger(EventRetry, "manual_sync_retry"); err != nil {
			r.mu.Unlock()
			return obsidianbind.SyncResult{}, err
		}
		if _, err := fsm.Trigger(EventValidateOK, "retry_validate_ok"); err != nil {
			r.mu.Unlock()
			return obsidianbind.SyncResult{}, err
		}
		if _, err := fsm.Trigger(EventInitOKWithSync, "retry_sync"); err != nil {
			r.mu.Unlock()
			return obsidianbind.SyncResult{}, err
		}
	} else {
		if _, err := fsm.Trigger(EventSyncTrigger, "sync_trigger"); err != nil {
			r.mu.Unlock()
			return obsidianbind.SyncResult{}, err
		}
	}
	rec.State = fsm.State()
	rec.UpdatedAt = r.nowFn().UTC()
	if err := r.persistLocked(); err != nil {
		r.mu.Unlock()
		return obsidianbind.SyncResult{}, err
	}
	r.mu.Unlock()

	return r.runSyncLocked(ctx, id, req, nil)
}

// Resolve resolves active conflicts on a binding in CONFLICT state and returns it to BOUND.
func (r *Registry) Resolve(ctx context.Context, id string, req ResolveRequest) (obsidianbind.SyncResult, error) {
	if !req.AllowMassDelete {
		if !req.Policy.Valid() || req.Policy == obsidianbind.ConflictManual {
			return obsidianbind.SyncResult{}, fmt.Errorf("%w: resolve policy must be keep_both_rename, source_wins, or obsidian_wins", ErrInvalidRequest)
		}
	}
	lock := r.getOpLock(id)
	lock.Lock()
	defer lock.Unlock()

	r.mu.Lock()
	rec, ok := r.records[id]
	fsm := r.fsms[id]
	if !ok || fsm == nil {
		r.mu.Unlock()
		return obsidianbind.SyncResult{}, ErrBindingNotFound
	}
	if _, err := fsm.Trigger(EventResolveConflict, "resolve_conflict"); err != nil {
		r.mu.Unlock()
		return obsidianbind.SyncResult{}, err
	}
	rec.State = fsm.State() // SYNCING
	rec.UpdatedAt = r.nowFn().UTC()
	if err := r.persistLocked(); err != nil {
		r.mu.Unlock()
		return obsidianbind.SyncResult{}, err
	}
	r.mu.Unlock()

	return r.runSyncLocked(ctx, id, obsidianbind.SyncRequest{BindingID: id, ForceFull: true, Trigger: "resolve"}, &req)
}

// Unbind detaches a binding and cleans up metadata (and optionally moves files to .trash/).
func (r *Registry) Unbind(_ context.Context, id string, cleanupMode string) error {
	mode := strings.TrimSpace(cleanupMode)
	if mode == "" {
		mode = "keep_files"
	}
	if mode != "keep_files" && mode != "trash_files" {
		return ErrInvalidCleanupMode
	}

	lock := r.getOpLock(id)
	lock.Lock()
	defer lock.Unlock()

	r.mu.Lock()
	rec, ok := r.records[id]
	fsm := r.fsms[id]
	if !ok || fsm == nil {
		r.mu.Unlock()
		return ErrBindingNotFound
	}
	if _, err := fsm.Trigger(EventUnbindRequest, "unbind:"+mode); err != nil {
		r.mu.Unlock()
		return err
	}
	rec.State = fsm.State() // UNBINDING
	rec.UpdatedAt = r.nowFn().UTC()
	_ = r.persistLocked()
	recCopy := cloneBindingRecord(*rec)
	r.mu.Unlock()

	if r.vaults != nil {
		if vault, vErr := r.vaults.GetVault(recCopy.VaultID); vErr == nil {
			if err := r.cleanupVaultTarget(vault.RootPath, recCopy, mode); err != nil {
				r.mu.Lock()
				_, _ = fsm.Trigger(EventCleanupFail, err.Error())
				rec.State = fsm.State()
				rec.LastErrorCode = "CLEANUP_FAIL"
				rec.LastError = err.Error()
				rec.UpdatedAt = r.nowFn().UTC()
				_ = r.persistLocked()
				r.mu.Unlock()
				return err
			}
		}
	}

	r.mu.Lock()
	_, _ = fsm.Trigger(EventCleanupOK, "cleanup_ok")
	delete(r.records, id)
	delete(r.options, id)
	delete(r.fsms, id)
	delete(r.lastResults, id)
	err := r.persistLocked()
	r.mu.Unlock()
	return err
}

func (r *Registry) runSyncLocked(ctx context.Context, id string, req obsidianbind.SyncRequest, resolve *ResolveRequest) (obsidianbind.SyncResult, error) {
	r.mu.RLock()
	rec, ok := r.records[id]
	fsm := r.fsms[id]
	if !ok || fsm == nil {
		r.mu.RUnlock()
		return obsidianbind.SyncResult{}, ErrBindingNotFound
	}
	recCopy := cloneBindingRecord(*rec)
	optsCopy := r.options[id]
	adapter := r.resolveAdapterLocked(recCopy.AdapterType)
	r.mu.RUnlock()

	if r.vaults == nil {
		return r.recordSyncFailure(id, fsm, "VAULT_NOT_FOUND", ErrVaultNotFound)
	}
	vault, vErr := r.vaults.GetVault(recCopy.VaultID)
	if vErr != nil {
		return r.recordSyncFailure(id, fsm, "VAULT_NOT_FOUND", ErrVaultNotFound)
	}

	sc := &SyncContext{
		Record:        recCopy,
		Spec:          r.buildSpec(recCopy, optsCopy),
		VaultRoot:     vault.RootPath,
		VaultReadOnly: vault.ReadOnly,
		Adapter:       adapter,
		Request:       req,
		Resolve:       resolve,
		Suppression:   r.suppression,
	}

	res, err := r.engine.Execute(ctx, sc)
	if err != nil {
		code := "SYNC_ERROR"
		if res != nil && res.ErrorCode != "" {
			code = res.ErrorCode
		}
		return r.recordSyncFailure(id, fsm, code, err)
	}

	now := r.nowFn().UTC()
	r.mu.Lock()
	rec = r.records[id]
	if rec == nil {
		r.mu.Unlock()
		return *res, nil
	}
	if res.State == obsidianbind.StateConflict {
		ev := EventConflictFound
		if res.ErrorCode == "MASS_DELETE_GUARD" {
			ev = EventMassDeleteGuard
		}
		_, _ = fsm.Trigger(ev, res.ErrorMessage)
		rec.State = fsm.State()
		rec.Conflicts = append([]obsidianbind.ConflictItem(nil), res.Conflicts...)
		rec.Stats.ConflictCount = len(rec.Conflicts)
		rec.LastErrorCode = res.ErrorCode
		rec.LastError = res.ErrorMessage
	} else {
		_, _ = fsm.Trigger(EventSyncOK, "sync_ok")
		fsm.RecordSuccess()
		rec.State = fsm.State()
		rec.LastSyncedAt = &now
		rec.NextRetryAt = nil
		rec.LastErrorCode = ""
		rec.LastError = ""
		rec.Stats.ConsecutiveFailures = 0
		rec.Stats.SyncedCount += res.Added + res.Updated + res.AppliedBack
		rec.Stats.LastSyncDurationMs = res.DurationMs
		if res.Cursor != "" {
			rec.Cursor = res.Cursor
		}
		// Keep rename conflict notices for UI visibility, or clear unresolved manual conflicts.
		if resolve != nil || len(res.Conflicts) == 0 {
			rec.Conflicts = nil
			rec.Stats.ConflictCount = 0
		} else {
			rec.Conflicts = append([]obsidianbind.ConflictItem(nil), res.Conflicts...)
			rec.Stats.ConflictCount = len(rec.Conflicts)
		}
	}
	rec.UpdatedAt = now
	cpRes := *res
	r.lastResults[id] = &cpRes
	_ = r.persistLocked()
	r.mu.Unlock()

	if !req.DryRun && (res.Added+res.Updated+res.Deleted > 0) && r.vaults != nil {
		_ = r.vaults.ReindexVault(recCopy.VaultID)
	}
	return *res, nil
}

func (r *Registry) recordSyncFailure(id string, fsm *BindingFSM, code string, err error) (obsidianbind.SyncResult, error) {
	now := r.nowFn().UTC()
	fails, nextRetry := fsm.RecordFailure(now)
	_, _ = fsm.Trigger(EventIOOrRPCFail, err.Error())

	res := obsidianbind.SyncResult{
		BindingID:    id,
		State:        fsm.State(),
		ErrorCode:    code,
		ErrorMessage: err.Error(),
		StartedAt:    now,
		FinishedAt:   now,
	}

	r.mu.Lock()
	if rec, ok := r.records[id]; ok {
		rec.State = fsm.State()
		rec.LastErrorCode = code
		rec.LastError = err.Error()
		rec.Stats.ConsecutiveFailures = fails
		rec.NextRetryAt = &nextRetry
		rec.UpdatedAt = now
		cp := res
		r.lastResults[id] = &cp
		_ = r.persistLocked()
	}
	r.mu.Unlock()
	return res, err
}

func (r *Registry) abortBindValidation(id string, fsm *BindingFSM, reason string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, _ = fsm.Trigger(EventValidateFail, reason)
	delete(r.records, id)
	delete(r.options, id)
	delete(r.fsms, id)
}

func (r *Registry) failBindInit(id string, fsm *BindingFSM, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, _ = fsm.Trigger(EventInitFail, err.Error())
	if rec, ok := r.records[id]; ok {
		rec.State = fsm.State()
		rec.LastErrorCode = "INIT_FAIL"
		rec.LastError = err.Error()
		rec.UpdatedAt = r.nowFn().UTC()
		_ = r.persistLocked()
	}
}

func (r *Registry) cleanupVaultTarget(vaultRoot string, rec obsidianbind.BindingRecord, mode string) error {
	if rec.Strategy == obsidianbind.StrategySymlinkBind {
		realRoot, err := filepath.EvalSymlinks(filepath.Clean(vaultRoot))
		if err != nil {
			return nil
		}
		targetAbs := filepath.Join(realRoot, filepath.FromSlash(rec.TargetSubdir))
		if !hasFSPathPrefix(targetAbs, realRoot) {
			return security.ErrPathEscape
		}
		if fi, err := os.Lstat(targetAbs); err == nil && fi.Mode()&os.ModeSymlink != 0 {
			return os.Remove(targetAbs)
		}
		return nil
	}

	metaRel := path.Join(rec.TargetSubdir, obsidianbind.BindingMetadataFile)
	if abs, _, err := security.ResolveInsideVault(vaultRoot, metaRel); err == nil {
		_ = os.Remove(abs)
	}
	if mode == "trash_files" {
		absDir, _, err := security.ResolveInsideVault(vaultRoot, rec.TargetSubdir)
		if err != nil {
			return err
		}
		if _, statErr := os.Stat(absDir); os.IsNotExist(statErr) {
			return nil
		}
		trashRel := path.Join(".trash", fmt.Sprintf("%s-%s", r.nowFn().UTC().Format("20060102-150405"), path.Base(rec.TargetSubdir)))
		trashAbs, _, err := security.ResolveInsideVault(vaultRoot, trashRel)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(trashAbs), 0o755); err != nil {
			return err
		}
		return os.Rename(absDir, trashAbs)
	}
	return nil
}

func (r *Registry) resolveAdapterLocked(adapterType string) obsidianbind.ObsidianPathAdapter {
	if a, ok := r.adapters[adapterType]; ok {
		return a
	}
	return r.defaultAdapter
}

func (r *Registry) buildSpec(rec obsidianbind.BindingRecord, opts map[string]any) obsidianbind.BindingSpec {
	return obsidianbind.BindingSpec{
		BindingID:      rec.ID,
		SourcePluginID: rec.SourcePluginID,
		SlotID:         rec.SlotID,
		AdapterType:    rec.AdapterType,
		VaultID:        rec.VaultID,
		TargetSubdir:   rec.TargetSubdir,
		Strategy:       rec.Strategy,
		ConflictPolicy: rec.ConflictPolicy,
		WithFolderNote: rec.WithFolderNote,
		Options:        opts,
	}
}

func (r *Registry) getOpLock(id string) *sync.Mutex {
	r.opLocksMu.Lock()
	defer r.opLocksMu.Unlock()
	m, ok := r.opLocks[id]
	if !ok {
		m = &sync.Mutex{}
		r.opLocks[id] = m
	}
	return m
}

type persistedBindings struct {
	SchemaVersion string                       `json:"schemaVersion"`
	Bindings      []obsidianbind.BindingRecord `json:"bindings"`
}

func (r *Registry) loadAndRecover() error {
	r.mu.Lock()
	defer r.mu.Unlock()

	filePath := filepath.Join(r.stateDir, bindingsFileName)
	raw, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}

	var list []obsidianbind.BindingRecord
	var wrapped persistedBindings
	if err := json.Unmarshal(raw, &wrapped); err == nil && wrapped.Bindings != nil {
		list = wrapped.Bindings
	} else if err := json.Unmarshal(raw, &list); err != nil {
		return fmt.Errorf("parse %s: %w", bindingsFileName, err)
	}

	recoveredAny := false
	now := r.nowFn().UTC()
	for i := range list {
		rec := list[i]
		if rec.ID == "" {
			continue
		}
		fsm := NewFSM(rec.State, FSMConfig{Now: r.nowFn})
		if newState, recovered := fsm.RecoverCrash("startup_transient_recovery"); recovered {
			rec.State = newState
			rec.LastErrorCode = "CRASH_RECOVERED"
			rec.LastError = "recovered transient state to DRIFTED on startup"
			rec.UpdatedAt = now
			recoveredAny = true
		}
		cp := rec
		r.records[rec.ID] = &cp
		r.fsms[rec.ID] = fsm
	}
	if recoveredAny {
		return r.persistLocked()
	}
	return nil
}

func (r *Registry) persistLocked() error {
	list := make([]obsidianbind.BindingRecord, 0, len(r.records))
	for _, rec := range r.records {
		list = append(list, cloneBindingRecord(*rec))
	}
	sort.Slice(list, func(i, j int) bool {
		if !list[i].CreatedAt.Equal(list[j].CreatedAt) {
			return list[i].CreatedAt.Before(list[j].CreatedAt)
		}
		return list[i].ID < list[j].ID
	})
	payload := persistedBindings{
		SchemaVersion: obsidianbind.SchemaVersion,
		Bindings:      list,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	return security.WriteFileAtomic(filepath.Join(r.stateDir, bindingsFileName), data, 0o644)
}

func cloneBindingRecord(rec obsidianbind.BindingRecord) obsidianbind.BindingRecord {
	if len(rec.Conflicts) > 0 {
		cp := make([]obsidianbind.ConflictItem, len(rec.Conflicts))
		copy(cp, rec.Conflicts)
		rec.Conflicts = cp
	}
	if rec.LastSyncedAt != nil {
		t := *rec.LastSyncedAt
		rec.LastSyncedAt = &t
	}
	if rec.NextRetryAt != nil {
		t := *rec.NextRetryAt
		rec.NextRetryAt = &t
	}
	return rec
}

func generateBindingID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "bnd_" + hex.EncodeToString(b[:])
}
