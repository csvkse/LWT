package store

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
)

func TestGetNovelMetaAndVolumeRoundTrip(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	res, err := st.CommitImportBatch(ImportBatchRequest{
		TargetMode:     "create_new",
		Title:          "  星海\r\n纪元  ",
		Premise:        "第一行\r\n第二行",
		IdempotencyKey: "imp_meta_roundtrip_01",
		Chapters: []ImportChapterInput{
			{
				Volume:    "第一卷\t潜龙在渊",
				Title:     "第一章\r\n启程",
				ContentMD: "正文第一段。\r\n\r\n正文第二段。",
			},
			{
				Volume:    "第二卷 风起云涌",
				Title:     "第二章 破局",
				ContentMD: "第二章内容。\r\n结束。",
			},
		},
	})
	if err != nil {
		t.Fatalf("CommitImportBatch: %v", err)
	}
	if res.ImportedCount != 2 || res.Idempotent {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.Novel.Title != "星海 纪元" {
		t.Fatalf("expected sanitized novel title, got %q", res.Novel.Title)
	}

	// GetNovelMeta should return metadata without loading chapter bodies.
	meta, err := st.GetNovelMeta(res.Novel.ID)
	if err != nil {
		t.Fatalf("GetNovelMeta: %v", err)
	}
	if len(meta.Chapters) != 2 {
		t.Fatalf("expected 2 chapters, got %d", len(meta.Chapters))
	}
	if meta.Chapters[0].ContentMD != "" || meta.Chapters[1].ContentMD != "" {
		t.Fatalf("GetNovelMeta should not load chapter bodies")
	}
	if meta.Chapters[0].Volume != "第一卷 潜龙在渊" || meta.Chapters[1].Volume != "第二卷 风起云涌" {
		t.Fatalf("unexpected volumes: %q, %q", meta.Chapters[0].Volume, meta.Chapters[1].Volume)
	}
	if meta.Chapters[0].Title != "第一章 启程" {
		t.Fatalf("expected sanitized chapter title, got %q", meta.Chapters[0].Title)
	}
	if meta.Chapters[0].InMemory || meta.Chapters[1].InMemory {
		t.Fatalf("imported chapters must default to InMemory=false")
	}

	// On-demand single chapter read should load LF-normalized body and preserve Volume.
	ch0, err := st.GetChapter(res.Novel.ID, meta.Chapters[0].ID)
	if err != nil {
		t.Fatalf("GetChapter: %v", err)
	}
	if ch0.Volume != "第一卷 潜龙在渊" {
		t.Fatalf("GetChapter lost Volume: %q", ch0.Volume)
	}
	if strings.Contains(ch0.ContentMD, "\r") || ch0.ContentMD != "正文第一段。\n\n正文第二段。" {
		t.Fatalf("unexpected ContentMD: %q", ch0.ContentMD)
	}

	// Verify files live exclusively in private/chapters/ and pass full GetNovel.
	privFiles, err := filepath.Glob(filepath.Join(st.bookDir(res.Novel.ID), "private", "chapters", "*.md"))
	if err != nil || len(privFiles) != 2 {
		t.Fatalf("expected 2 private chapter md files, got %v (err=%v)", privFiles, err)
	}
	memFiles, err := filepath.Glob(filepath.Join(st.bookDir(res.Novel.ID), "memory", "chapters", "*.md"))
	if err != nil || len(memFiles) != 0 {
		t.Fatalf("expected 0 memory chapter md files, got %v (err=%v)", memFiles, err)
	}
	full, err := st.GetNovel(res.Novel.ID)
	if err != nil {
		t.Fatalf("GetNovel: %v", err)
	}
	if len(full.Chapters) != 2 || full.Chapters[1].ContentMD != "第二章内容。\n结束。" {
		t.Fatalf("unexpected full novel chapters: %+v", full.Chapters)
	}
}

func TestCommitImportBatchCreateNewIdempotent(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	req := ImportBatchRequest{
		TargetMode:     "create_new",
		Title:          "幂等测试小说",
		IdempotencyKey: "imp_deadbeef12345678_87654321",
		Chapters: []ImportChapterInput{
			{Title: "第一章", ContentMD: "内容一"},
			{Title: "第二章", ContentMD: "内容二"},
		},
	}

	first, err := st.CommitImportBatch(req)
	if err != nil {
		t.Fatalf("first commit: %v", err)
	}
	if first.Idempotent || first.ImportedCount != 2 {
		t.Fatalf("unexpected first commit: %+v", first)
	}

	second, err := st.CommitImportBatch(req)
	if err != nil {
		t.Fatalf("second commit: %v", err)
	}
	if !second.Idempotent || second.Novel.ID != first.Novel.ID || second.ImportedCount != 0 {
		t.Fatalf("expected idempotent hit with same novel ID, got %+v", second)
	}

	novels, err := st.ListNovels()
	if err != nil {
		t.Fatalf("ListNovels: %v", err)
	}
	if len(novels) != 1 {
		t.Fatalf("expected 1 novel after idempotent retry, got %d", len(novels))
	}
}

func TestCommitImportBatchAppendExistingAndSingleStepUndo(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	// Create existing novel with 2 chapters.
	p, err := st.SaveNovel(model.NovelProject{Title: "已有连载小说"})
	if err != nil {
		t.Fatal(err)
	}
	p, origChapters, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "第一章 起源", ContentMD: "原始第一章正文"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "第二章 启程", ContentMD: "原始第二章正文"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	prevRevision := p.Revision
	undoBefore, _ := filepath.Glob(filepath.Join(st.bookDir(p.ID), "undo-*.json"))

	// Build 50 new chapters + 1 duplicate title to verify DedupeByTitle.
	incoming := make([]ImportChapterInput, 0, 51)
	incoming = append(incoming, ImportChapterInput{
		Title:     "第一章 起源",
		ContentMD: "重复章节内容",
	})
	for i := 1; i <= 50; i++ {
		incoming = append(incoming, ImportChapterInput{
			Volume:    "第二卷 追加卷",
			Title:     fmt.Sprintf("第%d章 追加章节", i+2),
			ContentMD: fmt.Sprintf("这是第 %d 章的追加正文。\r\n第二行。", i+2),
		})
	}

	res, err := st.CommitImportBatch(ImportBatchRequest{
		TargetMode:     "append_existing",
		TargetNovelID:  p.ID,
		IdempotencyKey: "imp_append50_key_01",
		DedupeByTitle:  true,
		Chapters:       incoming,
	})
	if err != nil {
		t.Fatalf("append CommitImportBatch: %v", err)
	}
	if res.Idempotent || res.ImportedCount != 50 || res.SkippedCount != 1 {
		t.Fatalf("unexpected append result: %+v", res)
	}
	if res.Novel.Revision != prevRevision+1 {
		t.Fatalf("expected revision %d, got %d", prevRevision+1, res.Novel.Revision)
	}
	if res.Novel.ChapterCount != 52 {
		t.Fatalf("expected 52 chapters, got %d", res.Novel.ChapterCount)
	}

	// Exactly 1 new undo file must be created for the 50-chapter batch.
	undoAfter, _ := filepath.Glob(filepath.Join(st.bookDir(p.ID), "undo-*.json"))
	if len(undoAfter) != len(undoBefore)+1 {
		t.Fatalf("expected %d undo files, got %d", len(undoBefore)+1, len(undoAfter))
	}

	// All appended chapters must be in private/ (InMemory=false).
	memFiles, _ := filepath.Glob(filepath.Join(st.bookDir(p.ID), "memory", "chapters", "*.md"))
	if len(memFiles) != 0 {
		t.Fatalf("expected 0 memory chapter files, got %d", len(memFiles))
	}

	// Duplicate append with same idempotency key must be a no-op.
	dupRes, err := st.CommitImportBatch(ImportBatchRequest{
		TargetMode:     "append_existing",
		TargetNovelID:  p.ID,
		IdempotencyKey: "imp_append50_key_01",
		Chapters:       incoming,
	})
	if err != nil {
		t.Fatalf("idempotent append retry: %v", err)
	}
	if !dupRes.Idempotent || dupRes.ImportedCount != 0 || dupRes.Novel.Revision != prevRevision+1 {
		t.Fatalf("unexpected idempotent append retry result: %+v", dupRes)
	}

	// Single-step undo via RestorePlan + Commit must roll back all 50 chapters cleanly.
	detail, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := st.RestorePlan(detail, prevRevision)
	if err != nil {
		t.Fatalf("RestorePlan: %v", err)
	}
	if len(plan.Added) != 50 {
		t.Fatalf("expected 50 chapters scheduled for removal in RestorePlan, got %d", len(plan.Added))
	}
	_, _, err = st.Commit(plan.Project, plan.Chapters, plan.Added)
	if err != nil {
		t.Fatalf("undo Commit: %v", err)
	}

	afterUndo, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterUndo.Chapters) != 2 {
		t.Fatalf("expected 2 chapters after undo, got %d", len(afterUndo.Chapters))
	}
	if afterUndo.Chapters[0].ID != origChapters[0].ID || afterUndo.Chapters[0].ContentMD != "原始第一章正文" ||
		afterUndo.Chapters[1].ID != origChapters[1].ID || afterUndo.Chapters[1].ContentMD != "原始第二章正文" {
		t.Fatalf("original chapters damaged after undo: %+v", afterUndo.Chapters)
	}

	// Verify zero orphan .md or .json files remain on disk.
	privFiles, _ := filepath.Glob(filepath.Join(st.bookDir(p.ID), "private", "chapters", "*.md"))
	sidecars, _ := filepath.Glob(filepath.Join(st.bookDir(p.ID), ".story-studio", "chapters", "*.json"))
	if len(privFiles) != 2 || len(sidecars) != 2 {
		t.Fatalf("orphan files left after undo: priv=%d sidecars=%d", len(privFiles), len(sidecars))
	}
	if _, err := os.Stat(filepath.Join(st.bookDir(p.ID), "pending.json")); !os.IsNotExist(err) {
		t.Fatalf("pending.json should not remain after commit/undo")
	}
}
