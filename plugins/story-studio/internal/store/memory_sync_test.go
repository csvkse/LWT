package store

import (
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
)

func TestAutoSyncMemoryChapterLifecycle(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var changeCalls atomic.Int32
	st.SetOnMemoryChange(func(novelID string) {
		changeCalls.Add(1)
	})

	// 1. When AutoSyncMemory is false, added chapters stay in private/ and don't trigger memory callback.
	pOff, err := st.SaveNovel(model.NovelProject{Title: "私有模式作品"})
	if err != nil {
		t.Fatal(err)
	}
	chOff, err := st.SaveChapter(model.NovelChapter{
		ProjectID: pOff.ID,
		ChapterNo: 1,
		Title:     "私有章",
		ContentMD: "只在私有目录。",
	})
	if err != nil {
		t.Fatal(err)
	}
	if chOff.InMemory {
		t.Fatalf("expected InMemory=false when AutoSyncMemory=false")
	}
	if changeCalls.Load() != 0 {
		t.Fatalf("expected 0 memory change callbacks, got %d", changeCalls.Load())
	}

	// 2. Enable AutoSyncMemory on a novel.
	p, err := st.SaveNovel(model.NovelProject{Title: "自动同步作品", AutoSyncMemory: true})
	if err != nil {
		t.Fatal(err)
	}
	bookDir := filepath.Join(st.Dir(), "novels", p.ID)

	// 2a. Manual add chapter -> auto InMemory=true in memory/chapters/<id>.md.
	ch1, err := st.SaveChapter(model.NovelChapter{
		ProjectID: p.ID,
		ChapterNo: 1,
		Title:     "第一章",
		ContentMD: "风起青萍之末。",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !ch1.InMemory {
		t.Fatalf("expected manual added chapter InMemory=true")
	}
	if _, err := os.Stat(filepath.Join(bookDir, "memory", "chapters", ch1.ID+".md")); err != nil {
		t.Fatalf("expected ch1 in memory/chapters/: %v", err)
	}
	if _, err := os.Stat(filepath.Join(bookDir, "private", "chapters", ch1.ID+".md")); !os.IsNotExist(err) {
		t.Fatalf("expected ch1 absent from private/chapters/, got err=%v", err)
	}
	if changeCalls.Load() != 1 {
		t.Fatalf("expected 1 memory change callback after add, got %d", changeCalls.Load())
	}

	// 2b. Modify chapter content -> memory file updated & callback fired.
	ch1.ContentMD = "风起青萍之末，浪成微澜之间。"
	ch1Updated, err := st.SaveChapter(ch1)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(bookDir, "memory", "chapters", ch1.ID+".md"))
	if err != nil || !strings.Contains(string(raw), "浪成微澜之间") {
		t.Fatalf("expected updated content in memory file, got %q err=%v", string(raw), err)
	}
	if changeCalls.Load() != 2 {
		t.Fatalf("expected 2 memory change callbacks after content modify, got %d", changeCalls.Load())
	}

	// 2c. Metadata-only save (Summary change, unchanged body) -> no memory change callback.
	ch1Updated.Summary = "开篇起势"
	ch1Meta, err := st.SaveChapter(ch1Updated)
	if err != nil {
		t.Fatal(err)
	}
	if changeCalls.Load() != 2 {
		t.Fatalf("expected metadata-only edit not to trigger memory change, got %d", changeCalls.Load())
	}

	// 2d. Multi-chapter add via CommitReviewed (AI split) -> all non-empty chapters in memory/.
	detail, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	revBeforeSplit := detail.Project.Revision
	savedProj, addedSplit, err := st.CommitReviewed(detail.Project, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 2, Title: "第二章", ContentMD: "云涌苍穹。"},
		{ProjectID: p.ID, ChapterNo: 3, Title: "第三章", ContentMD: "雷动九霄。"},
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, ch := range addedSplit {
		if !ch.InMemory {
			t.Fatalf("expected AI split chapter %s InMemory=true", ch.ID)
		}
		if _, err := os.Stat(filepath.Join(bookDir, "memory", "chapters", ch.ID+".md")); err != nil {
			t.Fatalf("expected split chapter %s in memory/: %v", ch.ID, err)
		}
	}
	if changeCalls.Load() != 3 {
		t.Fatalf("expected 3 memory change callbacks after split commit, got %d", changeCalls.Load())
	}

	// 2e. Undo/rollback to revBeforeSplit -> removes split chapters from memory/.
	detailAfterSplit, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := st.RestorePlan(detailAfterSplit, revBeforeSplit)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CommitReviewed(plan.Project, plan.Chapters, plan.Added, nil); err != nil {
		t.Fatal(err)
	}
	for _, ch := range addedSplit {
		if _, err := os.Stat(filepath.Join(bookDir, "memory", "chapters", ch.ID+".md")); !os.IsNotExist(err) {
			t.Fatalf("expected rolled-back chapter %s removed from memory/, err=%v", ch.ID, err)
		}
	}
	if changeCalls.Load() != 4 {
		t.Fatalf("expected 4 memory change callbacks after rollback, got %d", changeCalls.Load())
	}

	// 2f. Append import -> auto InMemory=true in memory/chapters/.
	impRes, err := st.CommitImportBatch(ImportBatchRequest{
		TargetMode:    "append_existing",
		TargetNovelID: savedProj.ID,
		Chapters: []ImportChapterInput{
			{Title: "导入章一", ContentMD: "外部导入的正文一。"},
			{Title: "导入章二", ContentMD: "外部导入的正文二。"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if impRes.ImportedCount != 2 {
		t.Fatalf("expected 2 imported chapters, got %d", impRes.ImportedCount)
	}
	afterImp, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, ch := range afterImp.Chapters {
		if !ch.InMemory {
			t.Fatalf("expected chapter %s (%s) InMemory=true after append import", ch.ID, ch.Title)
		}
		if _, err := os.Stat(filepath.Join(bookDir, "memory", "chapters", ch.ID+".md")); err != nil {
			t.Fatalf("expected imported chapter %s in memory/: %v", ch.ID, err)
		}
	}
	if changeCalls.Load() != 5 {
		t.Fatalf("expected 5 memory change callbacks after append import, got %d", changeCalls.Load())
	}

	// 2g. Delete chapter -> removed from memory/ and callback fired.
	if err := st.DeleteChapter(p.ID, ch1Meta.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(bookDir, "memory", "chapters", ch1Meta.ID+".md")); !os.IsNotExist(err) {
		t.Fatalf("expected deleted chapter removed from memory/, err=%v", err)
	}
	if changeCalls.Load() != 6 {
		t.Fatalf("expected 6 memory change callbacks after delete, got %d", changeCalls.Load())
	}
}
