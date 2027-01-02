package obsidian

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"lwt/shared/lwtkit/obsidianbind"

	"lwt/plugins/signal-watch/internal/archive"
	"lwt/plugins/signal-watch/internal/model"
)

func TestSignalWatchObsidianAdapter_SpecAndCapabilities(t *testing.T) {
	arch, err := archive.NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	ad := NewSignalWatchObsidianAdapter(arch)

	if ad.Type() != AdapterType {
		t.Fatalf("expected type %q, got %q", AdapterType, ad.Type())
	}
	caps := ad.Capabilities()
	if caps.SupportsBiDir {
		t.Fatalf("signal-watch must not support bidirectional sync")
	}

	spec := ad.ExportSpec()
	if err := spec.Validate(); err != nil {
		t.Fatalf("ExportSpec.Validate failed: %v", err)
	}
	if spec.PluginID != PluginID {
		t.Fatalf("expected pluginId %q, got %q", PluginID, spec.PluginID)
	}
	if len(spec.Slots) == 0 || spec.Slots[0].DefaultStrategy != obsidianbind.StrategyMirrorOneWay {
		t.Fatalf("expected default strategy mirror_one_way, got %+v", spec.Slots)
	}
}

func TestSignalWatchObsidianAdapter_ScanRenderAndApplyBack(t *testing.T) {
	arch, err := archive.NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	now := time.Date(2026, 5, 10, 8, 0, 0, 0, time.UTC)
	longBody := strings.Repeat("深入研报正文内容段落。", 500)
	if err := arch.AppendItems([]*model.SignalItem{
		{
			ItemID:       "item_001",
			Category:     "ai",
			SourceID:     "src_hn",
			Title:        "AI Model Release",
			Summary:      "Summary of the release",
			BodyText:     longBody,
			CanonicalURL: "https://example.com/post/1",
			PublishedAt:  now,
			FetchedAt:    now,
		},
	}); err != nil {
		t.Fatalf("AppendItems: %v", err)
	}

	ad := NewSignalWatchObsidianAdapter(arch)
	ctx := context.Background()

	// Reject unsupported bidir strategy
	if err := ad.ValidateSource(ctx, obsidianbind.BindingSpec{
		SlotID:   DefaultSlotID,
		Strategy: obsidianbind.StrategyBidirIncremental,
	}); err == nil {
		t.Fatalf("expected error for unsupported bidir_incremental strategy")
	}

	bindingSpec := obsidianbind.BindingSpec{
		SlotID:   DefaultSlotID,
		Strategy: obsidianbind.StrategyMirrorOneWay,
	}
	if err := ad.ValidateSource(ctx, bindingSpec); err != nil {
		t.Fatalf("ValidateSource: %v", err)
	}

	entries, cursor, err := ad.Scan(ctx, bindingSpec, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if len(entries) < 2 {
		t.Fatalf("expected at least 2 entries (digest + raw), got %d", len(entries))
	}
	if cursor == "" {
		t.Fatalf("expected non-empty cursor")
	}

	foundDigest := false
	for _, e := range entries {
		if e.ContentHash == "" {
			t.Fatalf("entry %s missing ContentHash", e.LogicalPath)
		}
		if !e.ReadOnly {
			t.Fatalf("entry %s should be ReadOnly", e.LogicalPath)
		}
		if strings.HasSuffix(e.LogicalPath, "/digest.md") {
			foundDigest = true
			rendered, err := ad.RenderMarkdown(ctx, bindingSpec, e)
			if err != nil {
				t.Fatalf("RenderMarkdown digest: %v", err)
			}
			text := string(rendered)
			if !strings.Contains(text, "lwt_source: signal-watch") {
				t.Fatalf("expected lwt_source frontmatter in digest:\n%s", text)
			}
			if !strings.Contains(text, "[[raw/item_001|原文]]") {
				t.Fatalf("expected WikiLink rewrite in digest:\n%s", text)
			}
		}
	}
	if !foundDigest {
		t.Fatalf("digest.md not found in scanned entries: %+v", entries)
	}

	// Incremental scan with current cursor should return 0 entries
	more, _, err := ad.Scan(ctx, bindingSpec, cursor)
	if err != nil {
		t.Fatalf("incremental Scan: %v", err)
	}
	if len(more) != 0 {
		t.Fatalf("expected 0 entries after cursor, got %d", len(more))
	}

	// ApplyBack must fail with ErrReadOnly
	if err := ad.ApplyBack(ctx, bindingSpec, "ai/2026/05/2026-05-10/digest.md", []byte("# edit"), "abc"); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly, got %v", err)
	}
}
