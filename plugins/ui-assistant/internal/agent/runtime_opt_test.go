package agent

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRunStateMachineTransitions(t *testing.T) {
	fsm := NewRunStateMachine()
	if fsm.Current() != StateIdle {
		t.Fatalf("expected Idle, got %s", fsm.Current())
	}
	for _, s := range []RunState{StateCompacting, StatePlanning, StateToolRunning, StateFinalizing, StateCompleted} {
		if err := fsm.TransitionTo(s); err != nil {
			t.Fatalf("unexpected transition error to %s: %v", s, err)
		}
	}
	if fsm.TryTransition(StateToolRunning) {
		t.Fatalf("expected Completed -> ToolRunning to be rejected")
	}
}

func TestSpillStorePagedAndFilteredRead(t *testing.T) {
	store := NewSpillStore(4, 256, time.Minute)
	items := make([]map[string]any, 20)
	for i := range items {
		title := fmt.Sprintf("plugin-%d", i+1)
		if i == 14 {
			title = "target-service"
		}
		items[i] = map[string]any{"id": i + 1, "name": title}
	}
	raw, _ := json.Marshal(map[string]any{"ok": true, "items": items})
	spilled := store.SpillIfLarge("lwt:plugins.list", string(raw))

	var doc map[string]any
	if err := json.Unmarshal([]byte(spilled), &doc); err != nil {
		t.Fatalf("spilled output must be valid JSON: %v", err)
	}
	meta := doc["_spilled"].(map[string]any)
	refID := meta["refId"].(string)
	if len(doc["items"].([]any)) != DefaultSpillPreview {
		t.Fatalf("expected %d preview items", DefaultSpillPreview)
	}

	page := store.Read(refID, 8, 5, "")
	var pDoc map[string]any
	_ = json.Unmarshal([]byte(page), &pDoc)
	if int(pDoc["returned"].(float64)) != 5 {
		t.Fatalf("expected 5 items on page 2, got %v", pDoc["returned"])
	}

	filtered := store.Read(refID, 0, 10, "target-service")
	var fDoc map[string]any
	_ = json.Unmarshal([]byte(filtered), &fDoc)
	if int(fDoc["matched"].(float64)) != 1 {
		t.Fatalf("expected 1 filtered match, got %v", fDoc["matched"])
	}

	store.Clear()
	var expDoc map[string]any
	_ = json.Unmarshal([]byte(store.Read(refID, 0, 5, "")), &expDoc)
	if expDoc["ok"].(bool) {
		t.Fatalf("expected expired after Clear")
	}
}

// spillRefID extracts the handle id from a SpillIfLarge payload. Both shapes
// (array-preview object and plain-text wrapper) carry a top-level refId; the
// array shape nests it under _spilled, so both are checked.
func spillRefID(t *testing.T, spilled string) string {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal([]byte(spilled), &doc); err != nil {
		t.Fatalf("spilled payload must be valid JSON: %v", err)
	}
	if ref, _ := doc["refId"].(string); ref != "" {
		return ref
	}
	if meta, ok := doc["_spilled"].(map[string]any); ok {
		if ref, _ := meta["refId"].(string); ref != "" {
			return ref
		}
	}
	t.Fatalf("spilled payload missing refId: %.200s", spilled)
	return ""
}

// TestGate_SpillStoreMaxTotalBytesEvictsOldest guards the bounded-memory
// invariant of the Spill-to-Handle store: retained bytes must never exceed
// MaxTotalBytes, and eviction must drop the OLDEST handles first (the newest
// handle must stay readable). Without the byte cap, a burst of oversized tool
// outputs pins arbitrary memory in the resident plugin process.
func TestGate_SpillStoreMaxTotalBytesEvictsOldest(t *testing.T) {
	const maxTotal = 1024
	store := NewBoundedSpillStore(64, 64, maxTotal, time.Minute)
	blob := strings.Repeat("a", 700) // two entries exceed maxTotal, one does not

	ref1 := spillRefID(t, store.SpillIfLarge("gate:plain", blob))
	if store.Count() != 1 || store.TotalBytes() != len(blob) {
		t.Fatalf("after 1 spill want count=1 bytes=%d, got count=%d bytes=%d", len(blob), store.Count(), store.TotalBytes())
	}
	ref2 := spillRefID(t, store.SpillIfLarge("gate:plain", blob))
	if ref2 == ref1 {
		t.Fatalf("second spill must get a fresh refId, got %q", ref2)
	}
	if store.TotalBytes() > maxTotal {
		t.Fatalf("total bytes %d exceeded MaxTotalBytes %d", store.TotalBytes(), maxTotal)
	}
	if store.Count() != 1 {
		t.Fatalf("byte cap must evict down to one entry here, got count=%d bytes=%d", store.Count(), store.TotalBytes())
	}
	// Oldest handle first: FIFO order, not "drop everything".
	if res := store.Read(ref1, 0, 100, ""); !strings.Contains(res, "ref_expired") {
		t.Fatalf("oldest handle must be evicted under MaxTotalBytes, got: %s", res)
	}
	if res := store.Read(ref2, 0, 100, ""); !strings.Contains(res, `"ok":true`) {
		t.Fatalf("newest handle must remain readable, got: %s", res)
	}
}

// TestGate_SpillStoreDefaultMaxTotalBytesEnforced proves the shipped default
// constructor actually applies DefaultSpillMaxTotal (a declared-but-unused
// constant would be a single-point "paper fix").
func TestGate_SpillStoreDefaultMaxTotalBytesEnforced(t *testing.T) {
	store := NewSpillStore(16, 256, time.Minute)
	blob := strings.Repeat("z", 1500*1024) // 1.5 MiB per entry
	var refs []string
	for i := 0; i < 3; i++ {
		refs = append(refs, spillRefID(t, store.SpillIfLarge("gate:big", blob)))
	}
	if store.TotalBytes() > DefaultSpillMaxTotal {
		t.Fatalf("default store total bytes %d exceeded DefaultSpillMaxTotal %d", store.TotalBytes(), DefaultSpillMaxTotal)
	}
	if store.Count() >= 3 {
		t.Fatalf("3 x 1.5MiB entries must not all survive under DefaultSpillMaxTotal(4MiB), count=%d bytes=%d", store.Count(), store.TotalBytes())
	}
	if res := store.Read(refs[0], 0, 100, ""); !strings.Contains(res, "ref_expired") {
		t.Fatalf("oldest default-bounded handle must be evicted, got: %s", res)
	}
	if res := store.Read(refs[len(refs)-1], 0, 100, ""); !strings.Contains(res, `"ok":true`) {
		t.Fatalf("newest handle must survive, got: %s", res)
	}
}

// TestGate_SpillStoreSingleEntryCap guards the per-entry ceiling: a single huge
// tool output must be truncated to DefaultSpillMaxEntry before it is retained,
// so "one giant payload" cannot exhaust the whole byte budget on its own.
func TestGate_SpillStoreSingleEntryCap(t *testing.T) {
	store := NewSpillStore(4, 64, time.Minute)
	huge := strings.Repeat("X", DefaultSpillMaxEntry+4096)
	ref := spillRefID(t, store.SpillIfLarge("gate:huge", huge))

	if store.TotalBytes() != DefaultSpillMaxEntry {
		t.Fatalf("single entry must be capped at DefaultSpillMaxEntry=%d, got bytes=%d", DefaultSpillMaxEntry, store.TotalBytes())
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(store.Read(ref, 0, 10, "")), &doc); err != nil {
		t.Fatalf("read must return JSON: %v", err)
	}
	if got := int(doc["totalChars"].(float64)); got != DefaultSpillMaxEntry {
		// Read() reports the retained (capped) length, not the original payload.
		t.Fatalf("retained text must be capped at %d chars, got %d", DefaultSpillMaxEntry, got)
	}
	var wrapper map[string]any
	if err := json.Unmarshal([]byte(store.SpillIfLarge("gate:huge2", huge)), &wrapper); err != nil {
		t.Fatalf("spill payload must be JSON: %v", err)
	}
	if int(wrapper["totalChars"].(float64)) != len(huge) {
		t.Fatalf("preview wrapper must still report the original char count")
	}
}

func TestReadOnlyToolCacheAndTraceRingBuffer(t *testing.T) {
	cache := NewReadOnlyToolCache(time.Minute)
	cache.Set("docker", "containers.list", "h1", `{"ok":true}`)
	if v, ok := cache.Get("docker", "containers.list", "h1"); !ok || v == "" {
		t.Fatalf("expected cache hit")
	}
	cache.InvalidateDomain("docker")
	if _, ok := cache.Get("docker", "containers.list", "h1"); ok {
		t.Fatalf("expected cache invalidated")
	}

	ring := NewTraceRingBuffer(2)
	for i := 0; i < 3; i++ {
		tc := NewTraceCollector()
		tc.RecordUsage(1000, 100, 800)
		tc.AddSpan("tool", "docker:containers.list", "", "ok", 0, 0, map[string]any{"cacheHit": true})
		ring.Add(tc.Snapshot())
	}
	list := ring.List()
	if len(list) != 2 {
		t.Fatalf("expected ring capacity 2, got %d", len(list))
	}
	if list[0].Diagnosis.CachedTokenRate != 0.8 || list[0].Diagnosis.CacheHitRate != 1.0 {
		t.Fatalf("unexpected diagnosis: %+v", list[0].Diagnosis)
	}
}
