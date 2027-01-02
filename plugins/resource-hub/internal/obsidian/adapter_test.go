package obsidian

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lwt/shared/lwtkit/obsidianbind"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func TestResourceHubObsidianAdapter_SpecAndCapabilities(t *testing.T) {
	st, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatalf("storage.Open: %v", err)
	}
	defer st.Close()

	ad := NewResourceHubObsidianAdapter(st)
	if ad.Type() != AdapterType {
		t.Fatalf("expected type %q, got %q", AdapterType, ad.Type())
	}
	caps := ad.Capabilities()
	if caps.SupportsBiDir {
		t.Fatalf("resource-hub must not support bidirectional sync")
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

func TestResourceHubObsidianAdapter_PrepareScanRenderAndApplyBack(t *testing.T) {
	st, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatalf("storage.Open: %v", err)
	}
	defer st.Close()

	// Write a sample exported text file inside layout.Exports
	samplePath := filepath.Join(st.Layout().Exports, "tang_poem.txt")
	sampleContent := "床前明月光，疑是地上霜。"
	if err := os.WriteFile(samplePath, []byte(sampleContent), 0o640); err != nil {
		t.Fatalf("write sample file: %v", err)
	}

	if _, err := st.SaveFile(domain.StoredFile{
		ID:           "file_001",
		SourceID:     "chinese-poetry",
		Title:        "静夜思",
		Authors:      []string{"李白"},
		License:      "Public Domain",
		DetailURL:    "https://example.org/poem/1",
		Kind:         "export",
		Filename:     "tang_poem.txt",
		RelativePath: "exports/tang_poem.txt",
		MIME:         "text/plain",
		Size:         int64(len(sampleContent)),
		SHA256:       "deadbeef",
	}); err != nil {
		t.Fatalf("SaveFile: %v", err)
	}

	ad := NewResourceHubObsidianAdapter(st)
	ctx := context.Background()

	// Reject bidir_incremental
	if err := ad.ValidateSource(ctx, obsidianbind.BindingSpec{
		SlotID:   DefaultSlotID,
		Strategy: obsidianbind.StrategyBidirIncremental,
	}); err == nil {
		t.Fatalf("expected error for unsupported bidir_incremental strategy")
	}

	// Accept on_demand_snapshot
	if err := ad.ValidateSource(ctx, obsidianbind.BindingSpec{
		SlotID:   DefaultSlotID,
		Strategy: obsidianbind.StrategyOnDemandSnapshot,
	}); err != nil {
		t.Fatalf("expected on_demand_snapshot to be valid, got: %v", err)
	}

	spec := obsidianbind.BindingSpec{
		SlotID:   DefaultSlotID,
		Strategy: obsidianbind.StrategyMirrorOneWay,
	}
	entries, cursor, err := ad.Scan(ctx, spec, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries (index.md + card), got %d: %+v", len(entries), entries)
	}
	if cursor == "" {
		t.Fatalf("expected non-empty cursor")
	}

	var foundCard bool
	for _, e := range entries {
		if e.ContentHash == "" {
			t.Fatalf("entry %s missing ContentHash", e.LogicalPath)
		}
		if strings.HasPrefix(e.LogicalPath, "export/") {
			foundCard = true
			rendered, rerr := ad.RenderMarkdown(ctx, spec, e)
			if rerr != nil {
				t.Fatalf("RenderMarkdown: %v", rerr)
			}
			text := string(rendered)
			if !strings.Contains(text, "lwt_source: resource-hub") {
				t.Fatalf("missing frontmatter lwt_source:\n%s", text)
			}
			if !strings.Contains(text, sampleContent) {
				t.Fatalf("expected inline text content in card:\n%s", text)
			}
		}
	}
	if !foundCard {
		t.Fatalf("expected exported card entry, got %+v", entries)
	}

	// Incremental scan with unchanged files should return 0 entries
	more, _, err := ad.Scan(ctx, spec, cursor)
	if err != nil {
		t.Fatalf("incremental Scan: %v", err)
	}
	if len(more) != 0 {
		t.Fatalf("expected 0 entries after cursor, got %d", len(more))
	}

	// ApplyBack must fail with ErrReadOnly
	if err := ad.ApplyBack(ctx, spec, "index.md", []byte("# edit"), "abc"); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly, got %v", err)
	}
}
