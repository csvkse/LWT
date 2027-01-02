package obsidian

import (
	"context"
	"errors"
	"strings"
	"testing"

	"lwt/shared/lwtkit/obsidianbind"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

func TestStoryStudioObsidianAdapter_SpecScanRenderAndBiDirApplyBack(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	proj, err := st.SaveNovel(model.NovelProject{
		Title:     "星海纪元",
		Premise:   "群星彼端的远征",
		OutlineMD: "## 第一卷\n\n启程前往深空。",
	})
	if err != nil {
		t.Fatalf("SaveNovel: %v", err)
	}

	ch, err := st.SaveChapter(model.NovelChapter{
		ProjectID: proj.ID,
		ChapterNo: 1,
		Title:     "序章",
		ContentMD: "第一段正文内容。",
		Status:    "draft",
	})
	if err != nil {
		t.Fatalf("SaveChapter: %v", err)
	}

	ad := NewStoryStudioObsidianAdapter(st)
	if ad.Type() != AdapterType {
		t.Fatalf("expected type %q, got %q", AdapterType, ad.Type())
	}
	caps := ad.Capabilities()
	if !caps.SupportsBiDir {
		t.Fatalf("story-studio must support bidirectional sync")
	}

	spec := ad.ExportSpec()
	if err := spec.Validate(); err != nil {
		t.Fatalf("ExportSpec.Validate: %v", err)
	}
	if len(spec.Slots) < 2 {
		t.Fatalf("expected workspace + novel slot, got %d", len(spec.Slots))
	}
	if spec.Slots[0].DefaultStrategy != obsidianbind.StrategyBidirIncremental {
		t.Fatalf("expected default strategy bidir_incremental, got %q", spec.Slots[0].DefaultStrategy)
	}

	ctx := context.Background()
	bindingSpec := obsidianbind.BindingSpec{
		SlotID:   "novel:" + proj.ID,
		Strategy: obsidianbind.StrategyBidirIncremental,
	}
	if err := ad.ValidateSource(ctx, bindingSpec); err != nil {
		t.Fatalf("ValidateSource: %v", err)
	}
	// Also supports mirror_one_way
	if err := ad.ValidateSource(ctx, obsidianbind.BindingSpec{
		SlotID:   "novel:" + proj.ID,
		Strategy: obsidianbind.StrategyMirrorOneWay,
	}); err != nil {
		t.Fatalf("ValidateSource mirror_one_way: %v", err)
	}

	entries, cursor, err := ad.Scan(ctx, bindingSpec, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if cursor == "" {
		t.Fatalf("expected non-empty cursor")
	}

	var chEntry *obsidianbind.SourceEntry
	for i := range entries {
		if strings.HasPrefix(entries[i].LogicalPath, "章节/") {
			chEntry = &entries[i]
			break
		}
	}
	if chEntry == nil {
		t.Fatalf("chapter entry not found in scan: %+v", entries)
	}
	if chEntry.ReadOnly {
		t.Fatalf("chapter entry must be writable (ReadOnly=false)")
	}

	rendered, err := ad.RenderMarkdown(ctx, bindingSpec, *chEntry)
	if err != nil {
		t.Fatalf("RenderMarkdown: %v", err)
	}
	if !strings.Contains(string(rendered), "lwt_source: story-studio") || !strings.Contains(string(rendered), "# 序章\n\n第一段正文内容。") {
		t.Fatalf("unexpected rendered markdown:\n%s", string(rendered))
	}

	// ApplyBack with mismatched baseHash must fail with ErrConflict
	editedDoc := strings.Replace(string(rendered), "第一段正文内容。", "双向编辑后的正文内容。", 1)
	if err := ad.ApplyBack(ctx, bindingSpec, chEntry.LogicalPath, []byte(editedDoc), "wrong-hash"); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on hash mismatch, got %v", err)
	}

	// ApplyBack with invalid markdown structure (missing # heading) must fail
	if err := ad.ApplyBack(ctx, bindingSpec, chEntry.LogicalPath, []byte("no heading here"), chEntry.ContentHash); err == nil {
		t.Fatalf("expected error for invalid chapter structure")
	}

	// ApplyBack with matching ContentHash succeeds and commits via Store.Commit
	if err := ad.ApplyBack(ctx, bindingSpec, chEntry.LogicalPath, []byte(editedDoc), chEntry.ContentHash); err != nil {
		t.Fatalf("ApplyBack: %v", err)
	}

	reloaded, err := st.GetChapter(proj.ID, ch.ID)
	if err != nil {
		t.Fatalf("GetChapter after ApplyBack: %v", err)
	}
	if !strings.Contains(reloaded.ContentMD, "双向编辑后的正文内容。") {
		t.Fatalf("expected updated chapter content, got %q", reloaded.ContentMD)
	}
}
