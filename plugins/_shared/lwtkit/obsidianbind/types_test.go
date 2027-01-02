package obsidianbind

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

type stubAdapter struct{}

func (stubAdapter) Type() string                                                      { return "generic-dir" }
func (stubAdapter) ValidateSource(context.Context, BindingSpec) error                 { return nil }
func (stubAdapter) Scan(context.Context, BindingSpec, string) ([]SourceEntry, string, error) {
	return nil, "", nil
}
func (stubAdapter) RenderMarkdown(context.Context, BindingSpec, SourceEntry) ([]byte, error) {
	return []byte("# test"), nil
}
func (stubAdapter) ApplyBack(context.Context, BindingSpec, string, []byte, string) error { return nil }
func (stubAdapter) Capabilities() AdapterCapabilities {
	return AdapterCapabilities{
		SupportsBiDir:         true,
		SupportsAssets:        true,
		SupportedStrategies:   []SyncStrategy{StrategyMirrorOneWay, StrategyBidirIncremental},
		DefaultConflictPolicy: ConflictKeepBothRename,
	}
}

var _ ObsidianPathAdapter = stubAdapter{}

func TestEnumsValidation(t *testing.T) {
	validStates := []BindingState{
		StateUnbound, StateValidating, StateBinding, StateBound,
		StateSyncing, StateDrifted, StateConflict, StateError, StateUnbinding,
	}
	for _, s := range validStates {
		if !s.Valid() {
			t.Errorf("expected state %q to be valid", s)
		}
	}
	if BindingState("UNKNOWN").Valid() {
		t.Error("expected UNKNOWN state to be invalid")
	}

	validStrategies := []SyncStrategy{
		StrategySymlinkBind, StrategyMirrorOneWay, StrategyBidirIncremental, StrategyOnDemandSnapshot,
	}
	for _, st := range validStrategies {
		if !st.Valid() {
			t.Errorf("expected strategy %q to be valid", st)
		}
	}
	if SyncStrategy("bogus").Valid() {
		t.Error("expected bogus strategy to be invalid")
	}
	if !StrategyBidirIncremental.IsBiDir() || StrategyMirrorOneWay.IsBiDir() {
		t.Error("unexpected IsBiDir result")
	}

	validPolicies := []ConflictPolicy{
		ConflictKeepBothRename, ConflictSourceWins, ConflictObsidianWins, ConflictManual,
	}
	for _, p := range validPolicies {
		if !p.Valid() {
			t.Errorf("expected conflict policy %q to be valid", p)
		}
	}
	if ConflictPolicy("bogus").Valid() {
		t.Error("expected bogus conflict policy to be invalid")
	}
}

func TestBindingStateTransitions(t *testing.T) {
	allowed := [][2]BindingState{
		{StateUnbound, StateValidating},
		{StateValidating, StateBinding},
		{StateValidating, StateError},
		{StateBinding, StateSyncing},
		{StateBinding, StateBound},
		{StateBound, StateSyncing},
		{StateBound, StateDrifted},
		{StateBound, StateUnbinding},
		{StateSyncing, StateBound},
		{StateSyncing, StateConflict},
		{StateSyncing, StateError},
		{StateConflict, StateSyncing},
		{StateError, StateValidating},
		{StateUnbinding, StateUnbound},
	}
	for _, pair := range allowed {
		if !pair[0].CanTransitionTo(pair[1]) {
			t.Errorf("expected %s -> %s to be allowed", pair[0], pair[1])
		}
	}

	disallowed := [][2]BindingState{
		{StateUnbound, StateBound},
		{StateUnbound, StateSyncing},
		{StateBound, StateUnbound},
		{StateError, StateBound},
		{StateConflict, StateBound},
	}
	for _, pair := range disallowed {
		if pair[0].CanTransitionTo(pair[1]) {
			t.Errorf("expected %s -> %s to be disallowed", pair[0], pair[1])
		}
	}

	if !StateSyncing.IsTransient() || StateBound.IsTransient() {
		t.Error("unexpected IsTransient result")
	}
}

func TestNormalizeSubdirAndOverlap(t *testing.T) {
	good := map[string]string{
		"SignalWatch":            "SignalWatch",
		"StoryStudio/MyNovel/":   "StoryStudio/MyNovel",
		`ResourceHub\Books\2027`: "ResourceHub/Books/2027",
	}
	for in, want := range good {
		got, err := NormalizeSubdir(in)
		if err != nil {
			t.Errorf("NormalizeSubdir(%q) unexpected error: %v", in, err)
		}
		if got != want {
			t.Errorf("NormalizeSubdir(%q) = %q, want %q", in, got, want)
		}
	}

	bad := []string{
		"",
		"   ",
		"/etc/passwd",
		"../escape",
		"a/../../b",
		".obsidian/plugins",
		"foo/.git/hooks",
		"foo/.trash/bar",
		"foo/" + BindingMetadataFile,
		"bad\x00path",
	}
	for _, in := range bad {
		if got, err := NormalizeSubdir(in); err == nil {
			t.Errorf("NormalizeSubdir(%q) expected error, got %q", in, got)
		}
	}

	if !SubdirsOverlap("A/B", "A/B") {
		t.Error("identical subdirs must overlap")
	}
	if !SubdirsOverlap("A/B", "A/B/C") {
		t.Error("parent/child subdirs must overlap")
	}
	if !SubdirsOverlap("A/B/C", "A/B") {
		t.Error("child/parent subdirs must overlap")
	}
	if SubdirsOverlap("A/B", "A/BC") {
		t.Error("sibling prefix 'A/B' and 'A/BC' must NOT overlap")
	}
}

func TestBindRequestAndExportSpecValidation(t *testing.T) {
	validReq := BindRequest{
		IdempotencyKey: "idem-1",
		SourcePluginID: "signal-watch",
		SlotID:         "archives:all",
		VaultID:        "vlt_main",
		TargetSubdir:   "SignalWatch/Archives",
		Strategy:       StrategyMirrorOneWay,
		ConflictPolicy: ConflictSourceWins,
		InitialSync:    true,
	}
	if err := validReq.Validate(); err != nil {
		t.Fatalf("expected valid BindRequest, got error: %v", err)
	}

	badReq := validReq
	badReq.Strategy = "invalid_strat"
	if err := badReq.Validate(); err == nil {
		t.Fatal("expected error for invalid strategy")
	}

	badReq2 := validReq
	badReq2.TargetSubdir = "../outside"
	if err := badReq2.Validate(); err == nil {
		t.Fatal("expected error for traversal targetSubdir")
	}

	spec := PluginExportSpec{
		SchemaVersion: SchemaVersion,
		PluginID:      "story-studio",
		PluginName:    "AI Story Studio",
		AdapterType:   "story-studio-novel",
		Slots: []ExportSlot{
			{
				SlotID:                "novel:nv_1",
				Label:                 "Novel One",
				DefaultSubdir:         "StoryStudio/NovelOne",
				SupportedStrategies:   []SyncStrategy{StrategyMirrorOneWay, StrategyBidirIncremental},
				DefaultStrategy:       StrategyBidirIncremental,
				DefaultConflictPolicy: ConflictKeepBothRename,
				SupportsWebhookPush:   true,
			},
		},
	}
	if err := spec.Validate(); err != nil {
		t.Fatalf("expected valid PluginExportSpec, got error: %v", err)
	}

	dupSpec := spec
	dupSpec.Slots = append(dupSpec.Slots, spec.Slots[0])
	if err := dupSpec.Validate(); err == nil {
		t.Fatal("expected error for duplicate slotId")
	}
}

func TestContractJSONRoundTrip(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	syncRes := SyncResult{
		JobID:      "job_1",
		BindingID:  "bnd_1",
		State:      StateBound,
		Added:      3,
		Updated:    1,
		Skipped:    2,
		Cursor:     "cur_9",
		StartedAt:  now,
		FinishedAt: now.Add(2 * time.Second),
		DurationMs: 2000,
	}
	rec := BindingRecord{
		ID:             "bnd_1",
		IdempotencyKey: "idem_1",
		SourcePluginID: "signal-watch",
		SlotID:         "archives:all",
		AdapterType:    "signal-watch",
		VaultID:        "vlt_main",
		TargetSubdir:   "SignalWatch",
		Strategy:       StrategyMirrorOneWay,
		ConflictPolicy: ConflictSourceWins,
		State:          StateBound,
		Cursor:         "cur_9",
		Stats:          BindingStats{TotalFiles: 6, SyncedCount: 6},
		CreatedAt:      now,
		UpdatedAt:      now,
		LastSyncedAt:   &now,
	}
	resp := BindResponse{
		OK:          true,
		Binding:     rec,
		InitialSync: &syncRes,
	}
	statusResp := BindingStatusResponse{
		Binding:         rec,
		Healthy:         true,
		ActiveConflicts: 0,
		LastResult:      &syncRes,
	}
	syncReq := SyncRequest{
		BindingID: "bnd_1",
		DryRun:    true,
		ForceFull: false,
		Trigger:   "manual",
	}

	for name, val := range map[string]any{
		"BindResponse":          resp,
		"BindingStatusResponse": statusResp,
		"SyncRequest":           syncReq,
	} {
		data, err := json.Marshal(val)
		if err != nil {
			t.Fatalf("marshal %s: %v", name, err)
		}
		if len(data) == 0 {
			t.Fatalf("empty JSON for %s", name)
		}
	}

	raw, _ := json.Marshal(statusResp)
	var decoded BindingStatusResponse
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal BindingStatusResponse: %v", err)
	}
	if decoded.Binding.ID != "bnd_1" || decoded.Binding.State != StateBound || !decoded.Healthy {
		t.Fatalf("unexpected round-trip result: %+v", decoded)
	}
}
