package binding

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"lwt/obsidian-vault/internal/model"
	"lwt/shared/lwtkit/obsidianbind"
)

type fakeVaultProvider struct {
	mu      sync.RWMutex
	vaults  map[string]model.Vault
	reindex int
}

func newFakeVaultProvider(vaults ...model.Vault) *fakeVaultProvider {
	m := make(map[string]model.Vault, len(vaults))
	for _, v := range vaults {
		m[v.ID] = v
	}
	return &fakeVaultProvider{vaults: m}
}

func (f *fakeVaultProvider) GetVault(id string) (model.Vault, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	v, ok := f.vaults[id]
	if !ok {
		return model.Vault{}, ErrVaultNotFound
	}
	return v, nil
}

func (f *fakeVaultProvider) ReindexVault(id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reindex++
	return nil
}

type fakeAdapter struct {
	mu          sync.Mutex
	adapterType string
	caps        obsidianbind.AdapterCapabilities
	files       map[string]string
	deleted     map[string]bool
	cursor      string
	applied     map[string]string
	validateErr error
}

func newFakeAdapter(adapterType string, bidir bool) *fakeAdapter {
	return &fakeAdapter{
		adapterType: adapterType,
		caps: obsidianbind.AdapterCapabilities{
			SupportsBiDir:         bidir,
			SupportsAssets:        true,
			DefaultConflictPolicy: obsidianbind.ConflictKeepBothRename,
		},
		files:   make(map[string]string),
		deleted: make(map[string]bool),
		applied: make(map[string]string),
		cursor:  "cur-1",
	}
}

func (a *fakeAdapter) Type() string { return a.adapterType }

func (a *fakeAdapter) Capabilities() obsidianbind.AdapterCapabilities { return a.caps }

func (a *fakeAdapter) ValidateSource(_ context.Context, _ obsidianbind.BindingSpec) error {
	return a.validateErr
}

func (a *fakeAdapter) Scan(_ context.Context, _ obsidianbind.BindingSpec, _ string) ([]obsidianbind.SourceEntry, string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	entries := make([]obsidianbind.SourceEntry, 0, len(a.files)+len(a.deleted))
	for p, content := range a.files {
		entries = append(entries, obsidianbind.SourceEntry{
			LogicalPath: p,
			SourceKey:   "key:" + p,
			Kind:        "markdown",
			ContentHash: contentSHA256([]byte(content)),
			ModifiedAt:  time.Now().UTC(),
			Content:     content,
		})
	}
	for p, del := range a.deleted {
		if del {
			entries = append(entries, obsidianbind.SourceEntry{
				LogicalPath: p,
				SourceKey:   "key:" + p,
				Kind:        "markdown",
				Deleted:     true,
				ModifiedAt:  time.Now().UTC(),
			})
		}
	}
	return entries, a.cursor, nil
}

func (a *fakeAdapter) RenderMarkdown(_ context.Context, _ obsidianbind.BindingSpec, entry obsidianbind.SourceEntry) ([]byte, error) {
	return []byte(entry.Content), nil
}

func (a *fakeAdapter) ApplyBack(_ context.Context, _ obsidianbind.BindingSpec, relPath string, content []byte, _ string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.files[relPath] = string(content)
	a.applied[relPath] = string(content)
	delete(a.deleted, relPath)
	return nil
}

func setupTestEnv(t *testing.T, opts ...RegistryOption) (*Registry, string, string) {
	t.Helper()
	stateDir := t.TempDir()
	vaultDir := t.TempDir()
	vp := newFakeVaultProvider(model.Vault{
		ID:       "v1",
		Name:     "MainVault",
		RootPath: vaultDir,
	})
	reg, err := NewRegistry(stateDir, vp, opts...)
	if err != nil {
		t.Fatalf("NewRegistry failed: %v", err)
	}
	return reg, stateDir, vaultDir
}

func TestBindingFSM_TransitionsAndIllegalRejection(t *testing.T) {
	fsm := NewFSM(obsidianbind.StateUnbound)

	// Reject illegal transitions from UNBOUND.
	for _, illegal := range []obsidianbind.BindingState{
		obsidianbind.StateBinding,
		obsidianbind.StateBound,
		obsidianbind.StateSyncing,
		obsidianbind.StateDrifted,
		obsidianbind.StateConflict,
		obsidianbind.StateError,
		obsidianbind.StateUnbinding,
	} {
		if err := fsm.Transition(illegal, "should fail"); !errors.Is(err, ErrIllegalTransition) {
			t.Fatalf("expected ErrIllegalTransition for UNBOUND -> %s, got %v", illegal, err)
		}
	}

	// Happy path + conflict + drifted + error + unbind lifecycle.
	steps := []struct {
		ev   Event
		want obsidianbind.BindingState
	}{
		{EventBindRequest, obsidianbind.StateValidating},
		{EventValidateOK, obsidianbind.StateBinding},
		{EventInitOK, obsidianbind.StateBound},
		{EventSyncTrigger, obsidianbind.StateSyncing},
		{EventConflictFound, obsidianbind.StateConflict},
		{EventResolveConflict, obsidianbind.StateSyncing},
		{EventSyncOK, obsidianbind.StateBound},
		{EventDriftDetected, obsidianbind.StateDrifted},
		{EventSyncTrigger, obsidianbind.StateSyncing},
		{EventIOOrRPCFail, obsidianbind.StateError},
		{EventRetry, obsidianbind.StateValidating},
		{EventValidateOK, obsidianbind.StateBinding},
		{EventInitOK, obsidianbind.StateBound},
		{EventUnbindRequest, obsidianbind.StateUnbinding},
		{EventCleanupOK, obsidianbind.StateUnbound},
	}
	for _, st := range steps {
		got, err := fsm.Trigger(st.ev, "step")
		if err != nil {
			t.Fatalf("event %s failed: %v", st.ev, err)
		}
		if got != st.want {
			t.Fatalf("event %s: got state %s, want %s", st.ev, got, st.want)
		}
	}

	// Verify CONFLICT cannot jump directly to BOUND without going through SYNCING.
	fsm2 := NewFSM(obsidianbind.StateConflict)
	if err := fsm2.Transition(obsidianbind.StateBound, "illegal shortcut"); !errors.Is(err, ErrIllegalTransition) {
		t.Fatalf("expected ErrIllegalTransition for CONFLICT -> BOUND, got %v", err)
	}
	// Verify ERROR cannot jump directly to BOUND.
	fsm3 := NewFSM(obsidianbind.StateError)
	if err := fsm3.Transition(obsidianbind.StateBound, "illegal shortcut"); !errors.Is(err, ErrIllegalTransition) {
		t.Fatalf("expected ErrIllegalTransition for ERROR -> BOUND, got %v", err)
	}
	// Verify UNBINDING cannot jump to SYNCING.
	fsm4 := NewFSM(obsidianbind.StateUnbinding)
	if err := fsm4.Transition(obsidianbind.StateSyncing, "illegal shortcut"); !errors.Is(err, ErrIllegalTransition) {
		t.Fatalf("expected ErrIllegalTransition for UNBINDING -> SYNCING, got %v", err)
	}
}

func TestRegistry_IdempotencyKey(t *testing.T) {
	reg, _, _ := setupTestEnv(t)
	adapter := newFakeAdapter("story-studio", true)
	reg.RegisterAdapter(adapter)

	req := obsidianbind.BindRequest{
		IdempotencyKey: "idem-story-001",
		SourcePluginID: "story-studio",
		SlotID:         "novel:1",
		AdapterType:    "story-studio",
		VaultID:        "v1",
		TargetSubdir:   "StoryStudio/Novel1",
		Strategy:       obsidianbind.StrategyMirrorOneWay,
	}

	resp1, err := reg.Bind(context.Background(), req)
	if err != nil {
		t.Fatalf("first Bind failed: %v", err)
	}
	if resp1.IdempotentHit {
		t.Fatalf("first Bind should not be an idempotent hit")
	}

	// Replay with identical idempotencyKey and parameters.
	resp2, err := reg.Bind(context.Background(), req)
	if err != nil {
		t.Fatalf("idempotent replay failed: %v", err)
	}
	if !resp2.IdempotentHit {
		t.Fatalf("expected IdempotentHit=true on replay")
	}
	if resp2.Binding.ID != resp1.Binding.ID {
		t.Fatalf("expected same binding ID %s, got %s", resp1.Binding.ID, resp2.Binding.ID)
	}

	// Reusing the same idempotencyKey with different subdir must fail with ErrIdempotencyConflict.
	badReq := req
	badReq.TargetSubdir = "StoryStudio/OtherNovel"
	if _, err := reg.Bind(context.Background(), badReq); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("expected ErrIdempotencyConflict, got %v", err)
	}
}

func TestRegistry_SubdirOverlap409(t *testing.T) {
	reg, _, _ := setupTestEnv(t)
	adapter := newFakeAdapter("signal-watch", false)
	reg.RegisterAdapter(adapter)

	_, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
		SourcePluginID: "signal-watch",
		SlotID:         "feed:1",
		AdapterType:    "signal-watch",
		VaultID:        "v1",
		TargetSubdir:   "Signals/Tech",
		Strategy:       obsidianbind.StrategyMirrorOneWay,
	})
	if err != nil {
		t.Fatalf("initial Bind failed: %v", err)
	}

	overlaps := []string{
		"Signals/Tech",       // exact match
		"Signals/Tech/Daily", // child of existing
		"Signals",            // ancestor of existing
	}
	for _, sub := range overlaps {
		_, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
			SourcePluginID: "signal-watch",
			SlotID:         "feed:2",
			AdapterType:    "signal-watch",
			VaultID:        "v1",
			TargetSubdir:   sub,
			Strategy:       obsidianbind.StrategyMirrorOneWay,
		})
		if !errors.Is(err, ErrSubdirOverlap) {
			t.Fatalf("expected ErrSubdirOverlap for %q, got %v", sub, err)
		}
	}

	// Non-overlapping sibling subdir must succeed.
	if _, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
		SourcePluginID: "signal-watch",
		SlotID:         "feed:3",
		AdapterType:    "signal-watch",
		VaultID:        "v1",
		TargetSubdir:   "Signals/Finance",
		Strategy:       obsidianbind.StrategyMirrorOneWay,
	}); err != nil {
		t.Fatalf("non-overlapping sibling subdir should succeed, got %v", err)
	}
}

func TestStrategy_MirrorOneWay(t *testing.T) {
	reg, _, vaultDir := setupTestEnv(t)
	adapter := newFakeAdapter("resource-hub", false)
	adapter.files["books/go.md"] = "# Go Programming\n"
	adapter.files["index.md"] = "# Index\n"
	reg.RegisterAdapter(adapter)

	bindResp, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
		SourcePluginID: "resource-hub",
		SlotID:         "library",
		AdapterType:    "resource-hub",
		VaultID:        "v1",
		TargetSubdir:   "Resources",
		Strategy:       obsidianbind.StrategyMirrorOneWay,
		InitialSync:    true,
	})
	if err != nil {
		t.Fatalf("Bind with InitialSync failed: %v", err)
	}
	if bindResp.Binding.State != obsidianbind.StateBound {
		t.Fatalf("expected BOUND, got %s", bindResp.Binding.State)
	}
	if bindResp.InitialSync == nil || bindResp.InitialSync.Added != 2 {
		t.Fatalf("expected 2 added files, got %+v", bindResp.InitialSync)
	}

	// Verify .lwt-binding.json exists and tracks both files.
	manifest, err := LoadManifest(vaultDir, "Resources")
	if err != nil {
		t.Fatalf("LoadManifest failed: %v", err)
	}
	if len(manifest.Files) != 2 {
		t.Fatalf("expected 2 files in manifest, got %d", len(manifest.Files))
	}

	// Re-sync with no changes -> 2 skipped.
	res2, err := reg.Sync(context.Background(), bindResp.Binding.ID, obsidianbind.SyncRequest{})
	if err != nil {
		t.Fatalf("second Sync failed: %v", err)
	}
	if res2.Skipped != 2 || res2.Added != 0 || res2.Updated != 0 {
		t.Fatalf("expected 2 skipped, got %+v", res2)
	}

	// Update one file and delete the other on source.
	adapter.files["books/go.md"] = "# Go Programming v2\n"
	delete(adapter.files, "index.md")
	adapter.deleted["index.md"] = true

	res3, err := reg.Sync(context.Background(), bindResp.Binding.ID, obsidianbind.SyncRequest{})
	if err != nil {
		t.Fatalf("third Sync failed: %v", err)
	}
	if res3.Updated != 1 || res3.Deleted != 1 {
		t.Fatalf("expected 1 updated & 1 deleted, got %+v", res3)
	}
	raw, err := os.ReadFile(filepath.Join(vaultDir, "Resources", "books", "go.md"))
	if err != nil || string(raw) != "# Go Programming v2\n" {
		t.Fatalf("unexpected file content: %q (err=%v)", string(raw), err)
	}
	if _, err := os.Stat(filepath.Join(vaultDir, "Resources", "index.md")); !os.IsNotExist(err) {
		t.Fatalf("expected deleted file to be removed from subdir")
	}
}

func TestStrategy_OnDemandSnapshot(t *testing.T) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	reg, _, vaultDir := setupTestEnv(t, WithClock(func() time.Time { return now }))
	adapter := newFakeAdapter("resource-hub", false)
	adapter.files["doc.md"] = "# Snapshot v1\n"
	reg.RegisterAdapter(adapter)

	bindResp, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
		SourcePluginID: "resource-hub",
		SlotID:         "snap",
		AdapterType:    "resource-hub",
		VaultID:        "v1",
		TargetSubdir:   "Archive",
		Strategy:       obsidianbind.StrategyOnDemandSnapshot,
		InitialSync:    true,
	})
	if err != nil {
		t.Fatalf("snapshot bind failed: %v", err)
	}
	snap1 := filepath.Join(vaultDir, "Archive", "snapshots", "20270102-120000", "doc.md")
	if _, err := os.Stat(snap1); err != nil {
		t.Fatalf("expected snapshot file %s: %v", snap1, err)
	}

	// Second snapshot at same timestamp must not overwrite the first.
	adapter.files["doc.md"] = "# Snapshot v2\n"
	if _, err := reg.Sync(context.Background(), bindResp.Binding.ID, obsidianbind.SyncRequest{}); err != nil {
		t.Fatalf("second snapshot failed: %v", err)
	}
	snap2 := filepath.Join(vaultDir, "Archive", "snapshots", "20270102-120000-01", "doc.md")
	data2, err := os.ReadFile(snap2)
	if err != nil || string(data2) != "# Snapshot v2\n" {
		t.Fatalf("expected second snapshot %s with v2, got %q (err=%v)", snap2, string(data2), err)
	}
	data1, _ := os.ReadFile(snap1)
	if string(data1) != "# Snapshot v1\n" {
		t.Fatalf("first snapshot should remain immutable, got %q", string(data1))
	}
}

func TestStrategy_SymlinkBind(t *testing.T) {
	reg, _, vaultDir := setupTestEnv(t)
	externalSrc := t.TempDir()
	if err := os.WriteFile(filepath.Join(externalSrc, "note.md"), []byte("# External\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Restricted root must be rejected.
	if _, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
		SourcePluginID: "generic-dir",
		SlotID:         "etc",
		VaultID:        "v1",
		TargetSubdir:   "BadLink",
		Strategy:       obsidianbind.StrategySymlinkBind,
		Options:        map[string]any{"sourceDir": "/etc"},
	}); !errors.Is(err, ErrInvalidSymlinkSrc) {
		t.Fatalf("expected ErrInvalidSymlinkSrc for /etc, got %v", err)
	}

	// Valid external directory must succeed.
	resp, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
		SourcePluginID: "generic-dir",
		SlotID:         "ext1",
		VaultID:        "v1",
		TargetSubdir:   "ExternalDocs",
		Strategy:       obsidianbind.StrategySymlinkBind,
		Options:        map[string]any{"sourceDir": externalSrc},
	})
	if err != nil {
		t.Fatalf("symlink Bind failed: %v", err)
	}
	linkPath := filepath.Join(vaultDir, "ExternalDocs")
	fi, err := os.Lstat(linkPath)
	if err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected symlink at %s, got err=%v", linkPath, err)
	}

	// Unbind removes symlink without deleting files in externalSrc.
	if err := reg.Unbind(context.Background(), resp.Binding.ID, "keep_files"); err != nil {
		t.Fatalf("Unbind symlink failed: %v", err)
	}
	if _, err := os.Lstat(linkPath); !os.IsNotExist(err) {
		t.Fatalf("expected symlink removed after Unbind")
	}
	if _, err := os.Stat(filepath.Join(externalSrc, "note.md")); err != nil {
		t.Fatalf("external source file must remain intact after Unbind: %v", err)
	}
}

func TestStrategy_BidirIncremental_AndSuppressionWindow(t *testing.T) {
	curTime := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	var timeMu sync.Mutex
	nowFn := func() time.Time {
		timeMu.Lock()
		defer timeMu.Unlock()
		return curTime
	}
	advance := func(d time.Duration) {
		timeMu.Lock()
		curTime = curTime.Add(d)
		timeMu.Unlock()
	}

	reg, _, vaultDir := setupTestEnv(t, WithClock(nowFn))
	adapter := newFakeAdapter("story-studio", true)
	adapter.files["ch1.md"] = "# Chapter 1\nHello\n"
	reg.RegisterAdapter(adapter)

	bindResp, err := reg.Bind(context.Background(), obsidianbind.BindRequest{
		SourcePluginID: "story-studio",
		SlotID:         "novel:1",
		AdapterType:    "story-studio",
		VaultID:        "v1",
		TargetSubdir:   "Novel",
		Strategy:       obsidianbind.StrategyBidirIncremental,
		ConflictPolicy: obsidianbind.ConflictKeepBothRename,
		InitialSync:    true,
	})
	if err != nil {
		t.Fatalf("bidir Bind failed: %v", err)
	}

	// 1.5s suppression window must be active right after self-write.
	if !reg.IsSuppressed("v1", "Novel/ch1.md") {
		t.Fatalf("expected Novel/ch1.md to be suppressed within 1.5s window")
	}
	advance(1000 * time.Millisecond)
	if !reg.IsSuppressed("v1", "Novel/ch1.md") {
		t.Fatalf("expected Novel/ch1.md to remain suppressed at 1.0s")
	}
	advance(600 * time.Millisecond)
	if reg.IsSuppressed("v1", "Novel/ch1.md") {
		t.Fatalf("expected suppression window to expire after 1.6s")
	}

	// Edit file in Vault -> bidirectional sync must ApplyBack to source.
	ch1Abs := filepath.Join(vaultDir, "Novel", "ch1.md")
	if err := os.WriteFile(ch1Abs, []byte("# Chapter 1\nEdited in Obsidian\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := reg.Sync(context.Background(), bindResp.Binding.ID, obsidianbind.SyncRequest{})
	if err != nil {
		t.Fatalf("bidir Sync failed: %v", err)
	}
	if res.AppliedBack != 1 {
		t.Fatalf("expected AppliedBack=1, got %+v", res)
	}
	if got := adapter.applied["ch1.md"]; got != "# Chapter 1\nEdited in Obsidian\n" {
		t.Fatalf("unexpected ApplyBack content: %q", got)
	}
}

func TestStrategy_BidirConflictPolicies(t *testing.T) {
	ctx := context.Background()

	t.Run("keep_both_rename", func(t *testing.T) {
		reg, _, vaultDir := setupTestEnv(t)
		adapter := newFakeAdapter("story-studio", true)
		adapter.files["ch1.md"] = "base"
		reg.RegisterAdapter(adapter)

		resp, err := reg.Bind(ctx, obsidianbind.BindRequest{
			SourcePluginID: "story-studio",
			SlotID:         "n1",
			AdapterType:    "story-studio",
			VaultID:        "v1",
			TargetSubdir:   "N1",
			Strategy:       obsidianbind.StrategyBidirIncremental,
			ConflictPolicy: obsidianbind.ConflictKeepBothRename,
			InitialSync:    true,
		})
		if err != nil {
			t.Fatal(err)
		}
		adapter.files["ch1.md"] = "source-edit"
		_ = os.WriteFile(filepath.Join(vaultDir, "N1", "ch1.md"), []byte("vault-edit"), 0o644)

		res, err := reg.Sync(ctx, resp.Binding.ID, obsidianbind.SyncRequest{})
		if err != nil {
			t.Fatal(err)
		}
		if res.State != obsidianbind.StateBound || len(res.Conflicts) != 1 || res.Conflicts[0].ConflictCopyPath == "" {
			t.Fatalf("expected BOUND with conflict copy path, got %+v", res)
		}
		copyData, err := os.ReadFile(filepath.Join(vaultDir, "N1", res.Conflicts[0].ConflictCopyPath))
		if err != nil || string(copyData) != "vault-edit" {
			t.Fatalf("expected conflict copy to preserve vault-edit, got %q (err=%v)", string(copyData), err)
		}
	})

	t.Run("source_wins", func(t *testing.T) {
		reg, _, vaultDir := setupTestEnv(t)
		adapter := newFakeAdapter("story-studio", true)
		adapter.files["ch1.md"] = "base"
		reg.RegisterAdapter(adapter)

		resp, _ := reg.Bind(ctx, obsidianbind.BindRequest{
			SourcePluginID: "story-studio",
			SlotID:         "n2",
			AdapterType:    "story-studio",
			VaultID:        "v1",
			TargetSubdir:   "N2",
			Strategy:       obsidianbind.StrategyBidirIncremental,
			ConflictPolicy: obsidianbind.ConflictSourceWins,
			InitialSync:    true,
		})
		adapter.files["ch1.md"] = "source-wins-body"
		_ = os.WriteFile(filepath.Join(vaultDir, "N2", "ch1.md"), []byte("vault-body"), 0o644)

		res, err := reg.Sync(ctx, resp.Binding.ID, obsidianbind.SyncRequest{})
		if err != nil {
			t.Fatal(err)
		}
		if res.State != obsidianbind.StateBound {
			t.Fatalf("expected BOUND, got %s", res.State)
		}
		got, _ := os.ReadFile(filepath.Join(vaultDir, "N2", "ch1.md"))
		if string(got) != "source-wins-body" {
			t.Fatalf("expected source-wins-body, got %q", string(got))
		}
	})

	t.Run("obsidian_wins", func(t *testing.T) {
		reg, _, vaultDir := setupTestEnv(t)
		adapter := newFakeAdapter("story-studio", true)
		adapter.files["ch1.md"] = "base"
		reg.RegisterAdapter(adapter)

		resp, _ := reg.Bind(ctx, obsidianbind.BindRequest{
			SourcePluginID: "story-studio",
			SlotID:         "n3",
			AdapterType:    "story-studio",
			VaultID:        "v1",
			TargetSubdir:   "N3",
			Strategy:       obsidianbind.StrategyBidirIncremental,
			ConflictPolicy: obsidianbind.ConflictObsidianWins,
			InitialSync:    true,
		})
		adapter.files["ch1.md"] = "source-body"
		_ = os.WriteFile(filepath.Join(vaultDir, "N3", "ch1.md"), []byte("obsidian-wins-body"), 0o644)

		res, err := reg.Sync(ctx, resp.Binding.ID, obsidianbind.SyncRequest{})
		if err != nil {
			t.Fatal(err)
		}
		if res.State != obsidianbind.StateBound || res.AppliedBack != 1 {
			t.Fatalf("expected BOUND with AppliedBack=1, got %+v", res)
		}
		if adapter.files["ch1.md"] != "obsidian-wins-body" {
			t.Fatalf("expected source updated to obsidian-wins-body, got %q", adapter.files["ch1.md"])
		}
	})

	t.Run("manual_and_resolve", func(t *testing.T) {
		reg, _, vaultDir := setupTestEnv(t)
		adapter := newFakeAdapter("story-studio", true)
		adapter.files["ch1.md"] = "base"
		reg.RegisterAdapter(adapter)

		resp, _ := reg.Bind(ctx, obsidianbind.BindRequest{
			SourcePluginID: "story-studio",
			SlotID:         "n4",
			AdapterType:    "story-studio",
			VaultID:        "v1",
			TargetSubdir:   "N4",
			Strategy:       obsidianbind.StrategyBidirIncremental,
			ConflictPolicy: obsidianbind.ConflictManual,
			InitialSync:    true,
		})
		adapter.files["ch1.md"] = "source-manual"
		_ = os.WriteFile(filepath.Join(vaultDir, "N4", "ch1.md"), []byte("vault-manual"), 0o644)

		res, err := reg.Sync(ctx, resp.Binding.ID, obsidianbind.SyncRequest{})
		if err != nil {
			t.Fatal(err)
		}
		if res.State != obsidianbind.StateConflict || len(res.Conflicts) != 1 {
			t.Fatalf("expected CONFLICT with 1 conflict, got %+v", res)
		}

		// Resolve using obsidian_wins -> transitions CONFLICT -> SYNCING -> BOUND.
		resolved, err := reg.Resolve(ctx, resp.Binding.ID, ResolveRequest{
			Policy: obsidianbind.ConflictObsidianWins,
		})
		if err != nil {
			t.Fatalf("Resolve failed: %v", err)
		}
		if resolved.State != obsidianbind.StateBound {
			t.Fatalf("expected BOUND after Resolve, got %s", resolved.State)
		}
		if adapter.files["ch1.md"] != "vault-manual" {
			t.Fatalf("expected source updated to vault-manual, got %q", adapter.files["ch1.md"])
		}
	})
}

func TestStrategy_BidirMassDeleteGuard(t *testing.T) {
	ctx := context.Background()
	reg, _, vaultDir := setupTestEnv(t)
	adapter := newFakeAdapter("story-studio", true)
	adapter.files["ch1.md"] = "1"
	adapter.files["ch2.md"] = "2"
	adapter.files["ch3.md"] = "3"
	adapter.files["ch4.md"] = "4"
	reg.RegisterAdapter(adapter)

	resp, err := reg.Bind(ctx, obsidianbind.BindRequest{
		SourcePluginID: "story-studio",
		SlotID:         "mass",
		AdapterType:    "story-studio",
		VaultID:        "v1",
		TargetSubdir:   "MassNovel",
		Strategy:       obsidianbind.StrategyBidirIncremental,
		ConflictPolicy: obsidianbind.ConflictKeepBothRename,
		InitialSync:    true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Delete 2 of 4 files on source (50% > 30%) -> must trigger MASS_DELETE_GUARD -> CONFLICT.
	delete(adapter.files, "ch1.md")
	delete(adapter.files, "ch2.md")
	adapter.deleted["ch1.md"] = true
	adapter.deleted["ch2.md"] = true

	res, err := reg.Sync(ctx, resp.Binding.ID, obsidianbind.SyncRequest{})
	if err != nil {
		t.Fatalf("Sync returned unexpected error: %v", err)
	}
	if res.State != obsidianbind.StateConflict {
		t.Fatalf("expected StateConflict on >30%% mass delete, got %s", res.State)
	}
	if res.ErrorCode != "MASS_DELETE_GUARD" {
		t.Fatalf("expected ErrorCode MASS_DELETE_GUARD, got %q", res.ErrorCode)
	}
	// Vault files must NOT have been deleted yet.
	if _, err := os.Stat(filepath.Join(vaultDir, "MassNovel", "ch1.md")); err != nil {
		t.Fatalf("ch1.md should be protected from deletion by mass-delete guard: %v", err)
	}
	rec, _ := reg.Get(resp.Binding.ID)
	if rec.State != obsidianbind.StateConflict {
		t.Fatalf("persisted record state should be CONFLICT, got %s", rec.State)
	}

	// Explicit Resolve with AllowMassDelete=true proceeds and returns to BOUND.
	resolved, err := reg.Resolve(ctx, resp.Binding.ID, ResolveRequest{
		Policy:          obsidianbind.ConflictSourceWins,
		AllowMassDelete: true,
	})
	if err != nil {
		t.Fatalf("Resolve mass delete failed: %v", err)
	}
	if resolved.State != obsidianbind.StateBound || resolved.Deleted != 2 {
		t.Fatalf("expected BOUND with 2 deleted after Resolve, got %+v", resolved)
	}
}

func TestRegistry_StartupCrashRecovery(t *testing.T) {
	stateDir := t.TempDir()
	vaultDir := t.TempDir()
	vp := newFakeVaultProvider(model.Vault{ID: "v1", Name: "Main", RootPath: vaultDir})

	now := time.Now().UTC()
	seed := persistedBindings{
		SchemaVersion: obsidianbind.SchemaVersion,
		Bindings: []obsidianbind.BindingRecord{
			{ID: "b_val", SourcePluginID: "p1", SlotID: "s1", VaultID: "v1", TargetSubdir: "A", Strategy: obsidianbind.StrategyMirrorOneWay, State: obsidianbind.StateValidating, CreatedAt: now, UpdatedAt: now},
			{ID: "b_bnd", SourcePluginID: "p1", SlotID: "s2", VaultID: "v1", TargetSubdir: "B", Strategy: obsidianbind.StrategyMirrorOneWay, State: obsidianbind.StateBinding, CreatedAt: now, UpdatedAt: now},
			{ID: "b_syn", SourcePluginID: "p1", SlotID: "s3", VaultID: "v1", TargetSubdir: "C", Strategy: obsidianbind.StrategyMirrorOneWay, State: obsidianbind.StateSyncing, CreatedAt: now, UpdatedAt: now},
			{ID: "b_unb", SourcePluginID: "p1", SlotID: "s4", VaultID: "v1", TargetSubdir: "D", Strategy: obsidianbind.StrategyMirrorOneWay, State: obsidianbind.StateUnbinding, CreatedAt: now, UpdatedAt: now},
			{ID: "b_ok", SourcePluginID: "p1", SlotID: "s5", VaultID: "v1", TargetSubdir: "E", Strategy: obsidianbind.StrategyMirrorOneWay, State: obsidianbind.StateBound, CreatedAt: now, UpdatedAt: now},
		},
	}
	raw, _ := json.MarshalIndent(seed, "", "  ")
	if err := os.WriteFile(filepath.Join(stateDir, bindingsFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	reg, err := NewRegistry(stateDir, vp)
	if err != nil {
		t.Fatalf("NewRegistry crash recovery failed: %v", err)
	}

	for _, id := range []string{"b_val", "b_bnd", "b_syn", "b_unb"} {
		rec, ok := reg.Get(id)
		if !ok {
			t.Fatalf("missing binding %s", id)
		}
		if rec.State != obsidianbind.StateDrifted {
			t.Fatalf("binding %s: expected recovered state DRIFTED, got %s", id, rec.State)
		}
		if rec.LastErrorCode != "CRASH_RECOVERED" {
			t.Fatalf("binding %s: expected LastErrorCode CRASH_RECOVERED, got %q", id, rec.LastErrorCode)
		}
	}

	okRec, _ := reg.Get("b_ok")
	if okRec.State != obsidianbind.StateBound {
		t.Fatalf("stable BOUND binding should stay BOUND, got %s", okRec.State)
	}

	// Verify recovered DRIFTED states were persisted to bindings.json.
	persistedRaw, err := os.ReadFile(filepath.Join(stateDir, bindingsFileName))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(persistedRaw), `"SYNCING"`) || strings.Contains(string(persistedRaw), `"VALIDATING"`) {
		t.Fatalf("persisted bindings.json still contains unrecovered transient state: %s", string(persistedRaw))
	}
}
