package archive

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lwt/plugins/signal-watch/internal/dedup"
	"lwt/plugins/signal-watch/internal/model"
)

func TestPathTraversalRejected(t *testing.T) {
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if _, err := mgr.SafeDayDir("../etc", "2026-12-31"); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal for bad category, got %v", err)
	}
	if _, err := mgr.SafeDayDir("ai_models", "2026-99-99"); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal for bad date, got %v", err)
	}
	if _, err := mgr.SafeResolveRel("../../etc/passwd"); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal for relative escape, got %v", err)
	}
}

func TestArchiveCrashRecoveryAndShadowReindex(t *testing.T) {
	dir := t.TempDir()
	mgr, err := NewManager(dir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	store, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer store.Close()

	now := time.Now().UTC().Truncate(time.Second)
	longBody := strings.Repeat("MCP runtime architecture details. ", 200) // > 4KiB externalized to raw/
	it1 := &model.SignalItem{
		ItemID:       model.ComputeItemID("src-1", "uid-1"),
		SourceID:     "src-1",
		SourceFamily: "tech_media",
		Category:     "ai_models",
		Kind:         "feed",
		CanonicalURL: "https://example.org/mcp-1",
		ExternalUID:  "uid-1",
		Title:        "MCP Runtime Launch",
		Summary:      "New MCP runtime released",
		BodyText:     longBody,
		Domain:       "example.org",
		Lang:         "en",
		PublishedAt:  now,
		FetchedAt:    now,
		Dedup: model.DedupInfo{
			CanonicalKey:  dedup.CanonicalKey("src-1", "uid-1", "https://example.org/mcp-1"),
			ContentSHA256: dedup.ContentSHA256("MCP Runtime Launch", longBody),
			SimHash64:     dedup.SimHash64("MCP Runtime Launch", longBody),
			Revision:      1,
		},
	}
	it1.Dedup.ClusterID = it1.ItemID

	if err := mgr.AppendItems([]*model.SignalItem{it1}); err != nil {
		t.Fatalf("AppendItems: %v", err)
	}
	if it1.BodyRef == "" {
		t.Fatalf("expected long body >4KiB to be externalized into BodyRef")
	}

	// Verify L1/L2/L3 dedup via Store
	ctx := context.Background()
	if err := store.UpsertItemsAndCheckpoint(ctx, []*model.SignalItem{it1}, nil); err != nil {
		t.Fatalf("UpsertItemsAndCheckpoint: %v", err)
	}

	// L1 hit
	decL1, err := store.ClassifyDedup(ctx, it1)
	if err != nil || decL1.Level != "L1" || !decL1.SkipArchive {
		t.Fatalf("expected L1 skip, got %+v err=%v", decL1, err)
	}

	// L2 exact hit from another source
	it2 := *it1
	it2.ItemID = model.ComputeItemID("src-2", "uid-2")
	it2.SourceID = "src-2"
	it2.Dedup.CanonicalKey = dedup.CanonicalKey("src-2", "uid-2", "https://mirror.org/mcp-1")
	decL2, err := store.ClassifyDedup(ctx, &it2)
	if err != nil || decL2.Level != "L2_exact" || decL2.ClusterID != it1.ItemID {
		t.Fatalf("expected L2_exact cluster merge, got %+v err=%v", decL2, err)
	}

	// Simulate power-loss truncated half-line at end of items.jsonl
	dateStr := now.Format("2006-01-02")
	dayDir, _ := mgr.SafeDayDir("ai_models", dateStr)
	jsonlPath := filepath.Join(dayDir, "items.jsonl")
	f, err := os.OpenFile(jsonlPath, os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatalf("open jsonl: %v", err)
	}
	_, _ = f.WriteString(`{"item_id":"half-written-power-loss","title":"corrupt`)
	_ = f.Close()

	repaired, recovered, err := mgr.RecoverRecentTails(2)
	if err != nil {
		t.Fatalf("RecoverRecentTails: %v", err)
	}
	if repaired != 1 || len(recovered) != 1 || recovered[0].ItemID != it1.ItemID {
		t.Fatalf("expected 1 repaired file & 1 recovered item, got repaired=%d len=%d", repaired, len(recovered))
	}
	if _, err := os.Stat(filepath.Join(dir, "state", "corrupt_tails.log")); err != nil {
		t.Fatalf("expected corrupt_tails.log backup to exist: %v", err)
	}

	// Shadow DB rebuild from archives must restore search results identically
	total, err := store.RebuildShadow(ctx, mgr)
	if err != nil {
		t.Fatalf("RebuildShadow: %v", err)
	}
	if total != 1 {
		t.Fatalf("expected 1 item rebuilt in shadow db, got %d", total)
	}
	res, err := store.SearchItems(ctx, SearchFilter{Query: "MCP", Limit: 10})
	if err != nil || len(res) != 1 || res[0].ItemID != it1.ItemID {
		t.Fatalf("expected FTS5 search after shadow rebuild to find %s, got %+v err=%v", it1.ItemID, res, err)
	}
}
