package importer

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/text/encoding/simplifiedchinese"

	"linuxwebtool.local/story-studio/internal/model"
)

func TestSplitter_StrategiesAndDiagnostics(t *testing.T) {
	// 1. Prologue preamble + too_short + too_long + number_gap + duplicate_title.
	svc := NewService(t.TempDir())
	longBody := strings.Repeat("这是一段用于测试超长章节诊断的中文段落。", 850) // ~16,150 chars > 15,000
	shortBody := "太短了。"
	normalBody := strings.Repeat("正常章节正文内容，超过一百个字以避免触发过短告警。", 6)

	text := "本书简介：这是一段出现在第一章之前的序言文字。\n\n" +
		"第一章 初遇\n" + shortBody + "\n\n" +
		"第三章 跳号章节\n" + longBody + "\n\n" +
		"第四章 重复标题\n" + normalBody + "\n\n" +
		"第四章 重复标题\n" + normalBody + "\n"

	job, err := svc.CreateFromText(context.Background(), CreateOptions{Title: "诊断测试"}, text)
	if err != nil {
		t.Fatalf("CreateFromText error: %v", err)
	}
	if len(job.Chapters) != 5 {
		t.Fatalf("got %d chapters, want 5: %+v", len(job.Chapters), job.Chapters)
	}

	assertHasWarn := func(idx int, code string) {
		t.Helper()
		for _, w := range job.Chapters[idx].Warnings {
			if w == code {
				return
			}
		}
		t.Fatalf("chapter %d (%q) missing warning %q; got %v", idx, job.Chapters[idx].Title, code, job.Chapters[idx].Warnings)
	}

	assertHasWarn(0, WarningProloguePreamble)
	assertHasWarn(1, WarningTooShort)
	assertHasWarn(2, WarningTooLong)
	assertHasWarn(2, WarningNumberGap) // 1 -> 3 skips chapter 2
	assertHasWarn(3, WarningDuplicateTitle)
	assertHasWarn(4, WarningDuplicateTitle)

	// 2. English chapter strategy + Roman numerals.
	enText := "Chapter I: Dawn\n" + strings.Repeat("The sun rose over the quiet valley. ", 10) + "\n\n" +
		"Chapter III: Storm\n" + strings.Repeat("Thunder echoed across the dark hills. ", 10) + "\n"
	enJob, err := svc.CreateFromText(context.Background(), CreateOptions{Title: "EN Test"}, enText)
	if err != nil {
		t.Fatalf("en import failed: %v", err)
	}
	if len(enJob.Chapters) != 2 || enJob.SplitStrategy != "en_chapter" {
		t.Fatalf("unexpected en job: split=%q chapters=%d", enJob.SplitStrategy, len(enJob.Chapters))
	}
	if !hasWarning(enJob.Chapters[1].Warnings, WarningNumberGap) {
		t.Fatalf("expected number_gap between Chapter I and Chapter III, got %v", enJob.Chapters[1].Warnings)
	}

	// 3. LengthFallbackStrategy when no headings match.
	unstructured := strings.Repeat("没有章节标题的连续长段落正文内容。\n", 400)
	lenJob, err := svc.CreateFromText(context.Background(), CreateOptions{
		Title:         "无标题长文",
		MaxChunkWords: 1200,
	}, unstructured)
	if err != nil {
		t.Fatalf("length fallback failed: %v", err)
	}
	if lenJob.SplitStrategy != "length" || len(lenJob.Chapters) < 3 {
		t.Fatalf("expected length fallback with >=3 chunks, got strategy=%q count=%d", lenJob.SplitStrategy, len(lenJob.Chapters))
	}

	// 4. Custom regex (valid + invalid).
	customText := "=== 01 ===\n内容一\n=== 02 ===\n内容二\n"
	cJob, err := svc.CreateFromText(context.Background(), CreateOptions{
		SplitStrategy: "custom",
		CustomRegex:   `^===\s+\d+\s+===$`,
	}, customText)
	if err != nil || len(cJob.Chapters) != 2 {
		t.Fatalf("custom regex failed: err=%v chapters=%d", err, len(cJob.Chapters))
	}
	_, err = svc.CreateFromText(context.Background(), CreateOptions{
		SplitStrategy: "custom",
		CustomRegex:   `[unclosed`,
	}, customText)
	if !errors.Is(err, ErrInvalidRegex) {
		t.Fatalf("expected ErrInvalidRegex, got %v", err)
	}
}

func TestService_StagingPaginationPatchReparseTTL(t *testing.T) {
	stateDir := t.TempDir()
	svc := NewService(stateDir)
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	svc.now = func() time.Time { return now }
	ctx := context.Background()

	// Create 5-chapter novel.
	var sb strings.Builder
	for i := 1; i <= 5; i++ {
		sb.WriteString("第")
		sb.WriteString(string(rune('0' + i)))
		sb.WriteString("章 标题\n")
		sb.WriteString("第一行正文。\n第二行正文。\n第三行正文。\n\n")
	}

	job, err := svc.CreateFromText(ctx, CreateOptions{Title: "Staging测试"}, sb.String())
	if err != nil {
		t.Fatalf("CreateFromText: %v", err)
	}
	if len(job.Chapters) != 5 {
		t.Fatalf("got %d chapters, want 5", len(job.Chapters))
	}

	// 1. Pagination test.
	page1, err := svc.GetJob(job.ID, 1, 2)
	if err != nil {
		t.Fatalf("GetJob page 1: %v", err)
	}
	if page1.TotalChapters != 5 || len(page1.Chapters) != 2 || page1.Chapters[0].Index != 0 || page1.Chapters[1].Index != 1 {
		t.Fatalf("unexpected page 1: total=%d len=%d", page1.TotalChapters, len(page1.Chapters))
	}
	page3, err := svc.GetJob(job.ID, 3, 2)
	if err != nil {
		t.Fatalf("GetJob page 3: %v", err)
	}
	if len(page3.Chapters) != 1 || page3.Chapters[0].Index != 4 {
		t.Fatalf("unexpected page 3: %+v", page3.Chapters)
	}

	// 2. Patch: merge_prev (merge index 1 into index 0 -> 4 chapters).
	job, err = svc.PatchChapter(job.ID, PatchChapterRequest{Op: "merge_prev", Index: 1})
	if err != nil {
		t.Fatalf("merge_prev: %v", err)
	}
	if len(job.Chapters) != 4 {
		t.Fatalf("after merge_prev got %d chapters, want 4", len(job.Chapters))
	}
	_, mergedContent, err := svc.GetChapterContent(job.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(mergedContent, "第一行正文") != 2 {
		t.Fatalf("expected merged content to contain both chapters: %q", mergedContent)
	}

	// 3. Patch: split_at (split index 0 at line 3 -> back to 5 chapters).
	splitTitle := "拆分后的新章"
	job, err = svc.PatchChapter(job.ID, PatchChapterRequest{Op: "split_at", Index: 0, LineNo: 3, Title: &splitTitle})
	if err != nil {
		t.Fatalf("split_at: %v", err)
	}
	if len(job.Chapters) != 5 || job.Chapters[1].Title != splitTitle {
		t.Fatalf("after split_at got %d chapters, ch1=%+v", len(job.Chapters), job.Chapters[1])
	}

	// 4. Patch: rename title & volume, exclude index 4.
	newTitle := "第一章 改名后"
	newVol := "第一卷 重塑"
	job, err = svc.PatchChapter(job.ID, PatchChapterRequest{Op: "rename", Index: 0, Title: &newTitle, Volume: &newVol})
	if err != nil {
		t.Fatalf("rename: %v", err)
	}
	if job.Chapters[0].Title != newTitle || job.Chapters[0].Volume != newVol {
		t.Fatalf("rename failed: %+v", job.Chapters[0])
	}
	job, err = svc.PatchChapter(job.ID, PatchChapterRequest{Op: "exclude", Index: 4})
	if err != nil {
		t.Fatalf("exclude: %v", err)
	}
	if !job.Chapters[4].Excluded {
		t.Fatalf("expected index 4 excluded")
	}

	// IterIncludedChapters should yield exactly 4 chapters.
	included := 0
	if err := svc.IterIncludedChapters(job.ID, func(entry model.ImportChapterEntry, content string) error {
		included++
		if entry.Excluded || strings.TrimSpace(content) == "" {
			t.Fatalf("unexpected excluded or empty chapter: %+v", entry)
		}
		return nil
	}); err != nil {
		t.Fatalf("IterIncludedChapters: %v", err)
	}
	if included != 4 {
		t.Fatalf("got %d included chapters, want 4", included)
	}

	// 5. Reparse with encoding override (starting from encoding_confirm state).
	gbkRaw, _ := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("第一章 重跑编码\n正文内容。\n"))
	mixed := append([]byte("序章 UTF8\n"), gbkRaw...)
	uncertainJob, err := svc.CreateFromReader(ctx, CreateOptions{Filename: "mixed.txt"}, bytes.NewReader(mixed))
	if err != nil {
		t.Fatalf("CreateFromReader mixed: %v", err)
	}
	if uncertainJob.Status != model.ImportStatusEncodingConfirm {
		t.Fatalf("expected encoding_confirm status, got %q", uncertainJob.Status)
	}
	// Now test Reparse switching split strategy on a valid GBK file.
	gbkJob, err := svc.CreateFromReader(ctx, CreateOptions{Filename: "reparse.txt"}, bytes.NewReader(gbkRaw))
	if err != nil {
		t.Fatalf("CreateFromReader gbk: %v", err)
	}
	reparsed, err := svc.Reparse(ctx, gbkJob.ID, ReparseOptions{Encoding: "gbk", SplitStrategy: "length", MaxChunkWords: 100})
	if err != nil {
		t.Fatalf("Reparse: %v", err)
	}
	if reparsed.DetectedEncoding != "gbk" || reparsed.SplitStrategy != "length" {
		t.Fatalf("unexpected reparse result: enc=%q split=%q", reparsed.DetectedEncoding, reparsed.SplitStrategy)
	}

	// 6. Idempotency key & MarkCommitted cleans up source.bin.
	k1 := ComputeIdempotencyKey(job, "novel-1")
	k2 := ComputeIdempotencyKey(job, "novel-1")
	if k1 != k2 || !strings.HasPrefix(k1, "imp_") {
		t.Fatalf("invalid idempotency key: %q vs %q", k1, k2)
	}
	if err := svc.MarkCommitted(job.ID, "novel-1"); err != nil {
		t.Fatalf("MarkCommitted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(stateDir, ".imports", job.ID, "source.bin")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected source.bin removed after MarkCommitted, got err=%v", err)
	}

	// 7. TTL expiry cleanup.
	now = now.Add(DefaultJobTTL + time.Minute)
	removed, err := svc.CleanupExpired()
	if err != nil {
		t.Fatalf("CleanupExpired: %v", err)
	}
	if removed < 2 {
		t.Fatalf("expected expired staging jobs cleaned up, got removed=%d", removed)
	}
}
