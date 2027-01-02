package store_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

func TestRewriteJobPersistenceIsolationAndStartupRecovery(t *testing.T) {
	dir := t.TempDir()
	st, err := store.New(dir)
	if err != nil {
		t.Fatal(err)
	}

	p, err := st.SaveNovel(model.NovelProject{
		Title:       "测试作品",
		RAGBindings: []model.RAGBinding{{KBID: "kb_mem", Role: "story_memory"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "第一章", ContentMD: "原第一章正文"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "第二章", ContentMD: "原第二章正文"},
		{ProjectID: p.ID, ChapterNo: 3, Title: "第三章", ContentMD: "原第三章正文"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	job, err := st.SaveRewriteJob(model.RewriteJob{
		NovelID:             p.ID,
		Status:              model.RewriteStatusRunning,
		ReviewPolicy:        model.RewritePolicyAutoStageAll,
		BaseProjectRevision: p.Revision,
		GlobalInstruction:   "统一去AI味",
		Items: []model.RewriteChapterItem{
			{ChapterID: chs[0].ID, ChapterNo: 1, Title: chs[0].Title, BaseRevision: chs[0].Revision, BaseBodyHash: chs[0].BodyHash, Status: model.RewriteItemReadyForReview, CandidateSummary: "新第一章摘要"},
			{ChapterID: chs[1].ID, ChapterNo: 2, Title: chs[1].Title, BaseRevision: chs[1].Revision, BaseBodyHash: chs[1].BodyHash, Status: model.RewriteItemGenerating},
			{ChapterID: chs[2].ID, ChapterNo: 3, Title: chs[2].Title, BaseRevision: chs[2].Revision, BaseBodyHash: chs[2].BodyHash, Status: model.RewriteItemPending},
		},
		CurrentIndex: 1,
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := st.SaveRewriteBaseline(p.ID, job.ID, chs[0].ID, "原第一章正文"); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveRewriteCandidate(p.ID, job.ID, chs[0].ID, "重写后第一章候选正文"); err != nil {
		t.Fatal(err)
	}

	// Verify job artifacts live strictly under .story-studio/jobs/<jobId>/ and do NOT pollute memory/.
	jobJSONPath := filepath.Join(dir, "novels", p.ID, ".story-studio", "jobs", job.ID, "job.json")
	if _, err := os.Stat(jobJSONPath); err != nil {
		t.Fatalf("expected persisted job.json at %s: %v", jobJSONPath, err)
	}
	memSnap, err := st.Memory(p.ID, "")
	if err != nil {
		t.Fatalf("Memory() failed (jobs directory must not pollute memory/): %v", err)
	}
	for k := range memSnap.Files {
		if strings.Contains(k, "jobs") || strings.Contains(k, job.ID) {
			t.Fatalf("rewrite job leaked into memory snapshot: %s", k)
		}
	}

	// Simulate process restart by opening a fresh Store on the same directory.
	st2, err := store.New(dir)
	if err != nil {
		t.Fatalf("reopen store failed: %v", err)
	}
	recovered, err := st2.GetRewriteJob(p.ID, job.ID)
	if err != nil {
		t.Fatalf("GetRewriteJob after restart failed: %v", err)
	}
	if recovered.Status != model.RewriteStatusPausedOnError {
		t.Fatalf("expected running job to self-heal to paused_on_error, got %q", recovered.Status)
	}
	if recovered.Error == "" {
		t.Fatalf("expected non-empty recovery reason on recovered job")
	}
	if recovered.Items[0].Status != model.RewriteItemReadyForReview || recovered.Items[0].CandidateSummary != "新第一章摘要" {
		t.Fatalf("already-generated chapter 1 must remain ready_for_review, got %+v", recovered.Items[0])
	}
	if recovered.Items[1].Status != model.RewriteItemPending {
		t.Fatalf("in-flight generating chapter 2 must reset to pending, got %q", recovered.Items[1].Status)
	}
	if recovered.Items[2].Status != model.RewriteItemPending {
		t.Fatalf("pending chapter 3 must stay pending, got %q", recovered.Items[2].Status)
	}

	cand1, err := st2.GetRewriteCandidate(p.ID, job.ID, chs[0].ID)
	if err != nil || cand1 != "重写后第一章候选正文" {
		t.Fatalf("expected chapter 1 candidate preserved across restart, got %q err=%v", cand1, err)
	}
	base1, err := st2.GetRewriteBaseline(p.ID, job.ID, chs[0].ID)
	if err != nil || base1 != "原第一章正文" {
		t.Fatalf("expected chapter 1 baseline preserved across restart, got %q err=%v", base1, err)
	}

	// List & Delete
	list, err := st2.ListRewriteJobs(p.ID, 10)
	if err != nil || len(list) != 1 || list[0].ID != job.ID {
		t.Fatalf("unexpected ListRewriteJobs: %+v err=%v", list, err)
	}
	if err := st2.DeleteRewriteJob(p.ID, job.ID); err != nil {
		t.Fatalf("DeleteRewriteJob failed: %v", err)
	}
	if _, err := st2.GetRewriteJob(p.ID, job.ID); err != store.ErrNotFound {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}
