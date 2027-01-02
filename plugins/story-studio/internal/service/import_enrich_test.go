package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type enrichMockLLM struct {
	mu           sync.Mutex
	failOnceChNo int
	failedOnce   bool
	chapterCalls int
	mapCalls     int
	reduceCalls  int
}

func (m *enrichMockLLM) StreamChat(ctx context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(opts.Messages) == 0 {
		return "", errors.New("empty messages")
	}
	sys := opts.Messages[0].Content
	user := ""
	if len(opts.Messages) > 1 {
		user = opts.Messages[len(opts.Messages)-1].Content
	}
	var out string
	switch {
	case strings.Contains(sys, "专业小说逆向解析编辑"):
		m.chapterCalls++
		if m.failOnceChNo > 0 && !m.failedOnce && strings.Contains(user, fmt.Sprintf("第%d章", m.failOnceChNo)) {
			m.failedOnce = true
			return "", errors.New("simulated transient llm error")
		}
		// Extract chapter title/number hint for deterministic assertions.
		resp, _ := json.Marshal(map[string]string{
			"summary":    fmt.Sprintf("自动摘要#%d：主角遭遇关键试炼并揭开暗线线索。", m.chapterCalls),
			"beat_sheet": fmt.Sprintf("时间/地点：古城夜雨｜人物：林渊、苏清｜冲突：神秘追杀#%d｜伏笔：残玉微光", m.chapterCalls),
		})
		out = string(resp)
	case strings.Contains(sys, "Map 阶段"):
		m.mapCalls++
		out = fmt.Sprintf("阶段%d提要：主角实力进阶，人物关系深化，核心势力浮出水面。", m.mapCalls)
	case strings.Contains(sys, "Reduce 阶段"):
		m.reduceCalls++
		resp, _ := json.Marshal(map[string]string{
			"premise":     "少年携残玉踏入星海迷局，揭开千年隐秘。",
			"style_guide": "冷峻克制，节奏紧凑，善用环境意象映衬人物心境。",
			"outline_md":  "# 全书总纲\n- 第一阶段：古城起事与残玉觉醒\n- 第二阶段：宗门暗流与真相逼近",
			"bible":       "## 核心人物\n- 林渊：坚韧谨慎\n- 苏清：外冷内热\n## 世界观与规则\n- 星辰灵脉体系\n## 伏笔与暗线\n- 残玉与古殿封印的渊源",
		})
		out = string(resp)
	default:
		out = `{"summary":"默认摘要","beat_sheet":"默认细纲"}`
	}
	if onDelta != nil {
		_ = onDelta(out)
	}
	return out, nil
}

func seedNovelWithChapters(t *testing.T, st *store.Store, title, outline, bible string, count int) (model.NovelProject, []model.NovelChapter) {
	t.Helper()
	res, err := st.CommitImportBatch(store.ImportBatchRequest{
		TargetMode: "create_new",
		Title:      title,
		Premise:    "已有简介",
		IterChapters: func(fn func(store.ImportChapterInput) error) error {
			for i := 1; i <= count; i++ {
				if err := fn(store.ImportChapterInput{
					Title:     fmt.Sprintf("风起第%d章", i),
					ContentMD: fmt.Sprintf("这是第%d章的正文内容，林渊与苏清在古城夜雨中探查残玉的秘密，发现了神秘势力的踪迹。", i),
				}); err != nil {
					return err
				}
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if outline != "" || bible != "" {
		proj := res.Novel
		proj.OutlineMD = outline
		proj.Bible = bible
		if _, _, err := st.Commit(proj, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	detail, err := st.GetNovel(res.Novel.ID)
	if err != nil {
		t.Fatal(err)
	}
	return detail.Project, detail.Chapters
}

func waitEnrichTerminal(t *testing.T, svc *service.Service, enrichID string) *service.ImportEnrichJob {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		j, err := svc.GetImportEnrichJob(enrichID, "", "")
		if err != nil {
			t.Fatal(err)
		}
		if j.Status != service.ImportEnrichStatusQueued && j.Status != service.ImportEnrichStatusRunning {
			return j
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for enrich job %s", enrichID)
	return nil
}

func TestImportEnrich_MapReduceAndReviewProposal(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mock := &enrichMockLLM{}
	svc := service.New(st, mock)

	origOutline := "作者手写原有总纲"
	origBible := "作者手写原有设定"
	proj, _ := seedNovelWithChapters(t, st, "星海残玉", origOutline, origBible, 5)

	job, err := svc.StartImportEnrich(context.Background(), service.StartImportEnrichRequest{
		ImportJobID: "imp_test_1",
		NovelID:     proj.ID,
		BatchSize:   2, // 5 chapters -> 3 Map batches (1-2, 3-4, 5-5) + 1 Reduce
	})
	if err != nil {
		t.Fatalf("StartImportEnrich failed: %v", err)
	}

	done := waitEnrichTerminal(t, svc, job.ID)
	if done.Status != service.ImportEnrichStatusReadyForReview {
		t.Fatalf("expected status=%s, got %s (err=%s)", service.ImportEnrichStatusReadyForReview, done.Status, done.Error)
	}
	if done.CompletedChapters != 5 || done.FailedChapters != 0 {
		t.Fatalf("unexpected chapter counts: completed=%d failed=%d", done.CompletedChapters, done.FailedChapters)
	}
	if len(done.MapDigests) != 3 {
		t.Fatalf("expected 3 map digests for 5 chapters with batch_size=2, got %d", len(done.MapDigests))
	}
	if done.Proposal == nil {
		t.Fatalf("expected non-nil reviewable proposal")
	}
	if !strings.Contains(done.Proposal.OutlineMD, "全书总纲") || !strings.Contains(done.Proposal.Bible, "核心人物") || !strings.Contains(done.Proposal.Bible, "伏笔与暗线") {
		t.Fatalf("unexpected proposal content: outline=%q bible=%q", done.Proposal.OutlineMD, done.Proposal.Bible)
	}
	if done.Proposal.ExistingOutlineMD != origOutline || done.Proposal.ExistingBible != origBible {
		t.Fatalf("proposal must preserve existing author settings snapshot")
	}
	if len(done.Proposal.ChapterUpdates) != 5 {
		t.Fatalf("expected 5 chapter updates in proposal, got %d", len(done.Proposal.ChapterUpdates))
	}

	// Verify NO silent overwrite occurred before explicit review & apply.
	beforeApply, err := st.GetNovel(proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if beforeApply.Project.OutlineMD != origOutline || beforeApply.Project.Bible != origBible {
		t.Fatalf("enrich must NOT silently overwrite author settings before apply: outline=%q bible=%q", beforeApply.Project.OutlineMD, beforeApply.Project.Bible)
	}
	for _, ch := range beforeApply.Chapters {
		if ch.Summary != "" || ch.BeatSheet != "" {
			t.Fatalf("chapter %d should remain untouched before apply", ch.ChapterNo)
		}
	}

	// Verify persisted job file lives under .story-studio/jobs/ (never in memory/).
	jobFile := filepath.Join(st.Dir(), "novels", proj.ID, ".story-studio", "jobs", job.ID+".json")
	if _, err := os.Stat(jobFile); err != nil {
		t.Fatalf("expected persisted enrich job at %s: %v", jobFile, err)
	}

	// Apply reviewed proposal with MergeMode=append to keep author's existing settings intact.
	applied, err := svc.ApplyImportEnrich(job.ID, service.ApplyImportEnrichRequest{
		MergeMode: "append",
	})
	if err != nil {
		t.Fatalf("ApplyImportEnrich failed: %v", err)
	}
	if applied.EnrichJob.Status != service.ImportEnrichStatusApplied {
		t.Fatalf("expected applied status, got %s", applied.EnrichJob.Status)
	}
	if !strings.Contains(applied.Project.OutlineMD, origOutline) || !strings.Contains(applied.Project.OutlineMD, "全书总纲") {
		t.Fatalf("append mode must keep original outline and append proposed outline, got: %q", applied.Project.OutlineMD)
	}
	if !strings.Contains(applied.Project.Bible, origBible) || !strings.Contains(applied.Project.Bible, "世界观与规则") {
		t.Fatalf("append mode must keep original bible and append proposed bible, got: %q", applied.Project.Bible)
	}
	afterApply, err := st.GetNovel(proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, ch := range afterApply.Chapters {
		if strings.TrimSpace(ch.Summary) == "" || strings.TrimSpace(ch.BeatSheet) == "" {
			t.Fatalf("expected chapter %d summary and beat_sheet to be populated after apply", ch.ChapterNo)
		}
	}
}

func TestImportEnrich_PartialFailureAndRetry(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mock := &enrichMockLLM{failOnceChNo: 2}
	svc := service.New(st, mock)
	proj, _ := seedNovelWithChapters(t, st, "断点续跑测试", "", "", 3)

	job, err := svc.StartImportEnrich(context.Background(), service.StartImportEnrichRequest{
		NovelID:   proj.ID,
		BatchSize: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	first := waitEnrichTerminal(t, svc, job.ID)
	if first.Status != service.ImportEnrichStatusPartial {
		t.Fatalf("expected partial_enriched when 1 chapter fails, got %s", first.Status)
	}
	if first.CompletedChapters != 2 || first.FailedChapters != 1 {
		t.Fatalf("expected 2 completed and 1 failed, got completed=%d failed=%d", first.CompletedChapters, first.FailedChapters)
	}
	if first.Proposal == nil {
		t.Fatalf("expected usable proposal even on partial enrichment")
	}

	retried, err := svc.RetryImportEnrich(job.ID)
	if err != nil {
		t.Fatal(err)
	}
	second := waitEnrichTerminal(t, svc, retried.ID)
	if second.Status != service.ImportEnrichStatusReadyForReview {
		t.Fatalf("expected ready_for_review after retry, got %s", second.Status)
	}
	if second.CompletedChapters != 3 || second.FailedChapters != 0 {
		t.Fatalf("expected 3 completed and 0 failed after retry, got completed=%d failed=%d", second.CompletedChapters, second.FailedChapters)
	}
}

func TestFocalWindowTruncation_LongNovelManifestAndAssistantContext(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &enrichMockLLM{})

	// 1. 100-chapter novel (> 60) must activate focal-window truncation.
	proj100, chs100 := seedNovelWithChapters(t, st, "百章长篇测试", "总纲", "设定", 100)
	ch50 := chs100[49] // ChapterNo = 50

	// 1a. workspace_manifest via StoryToolProvider with focus_chapter=50
	tools := svc.StoryTools()
	manifestFocused, err := tools.CallTool(context.Background(), "workspace_manifest", map[string]any{
		"novel_id":      proj100.ID,
		"focus_chapter": "50",
	})
	if err != nil {
		t.Fatalf("workspace_manifest failed: %v", err)
	}
	for _, want := range []string{
		"已启用焦点窗口截断",
		"grep_novel",
		"read_chapter",
		"第1章《风起第1章》",
		"第10章《风起第10章》",
		"第35章《风起第35章》",
		"第50章《风起第50章》",
		"第65章《风起第65章》",
		"第91章《风起第91章》",
		"第100章《风起第100章》",
		"已省略第11-34章，共24章",
		"已省略第66-90章，共25章",
	} {
		if !strings.Contains(manifestFocused, want) {
			t.Fatalf("focused workspace_manifest missing %q\noutput:\n%s", want, manifestFocused)
		}
	}
	for _, omitted := range []string{"第11章《风起第11章》", "第34章《风起第34章》", "第66章《风起第66章》", "第90章《风起第90章》"} {
		if strings.Contains(manifestFocused, omitted) {
			t.Fatalf("focused workspace_manifest should omit %q", omitted)
		}
	}

	// 1b. workspace_manifest without focus_chapter keeps first 10 + last 10
	manifestNoFocus, err := tools.CallTool(context.Background(), "workspace_manifest", map[string]any{
		"novel_id": proj100.ID,
	})
	if err != nil {
		t.Fatalf("workspace_manifest (no focus) failed: %v", err)
	}
	if !strings.Contains(manifestNoFocus, "已省略第11-90章，共80章") || strings.Contains(manifestNoFocus, "第50章《风起第50章》") {
		t.Fatalf("unfocused workspace_manifest should omit chapters 11-90:\n%s", manifestNoFocus)
	}

	// 1c. BuildAssistantContext with ChapterID = ch50.ID
	ctxText, err := svc.BuildAssistantContext(store.AssistantContextRef{
		NovelID:   proj100.ID,
		ChapterID: ch50.ID,
	})
	if err != nil {
		t.Fatalf("BuildAssistantContext failed: %v", err)
	}
	for _, want := range []string{
		"已启用焦点窗口截断",
		"grep_novel",
		"read_chapter",
		"第1章《风起第1章》",
		"第10章《风起第10章》",
		"第35章《风起第35章》",
		"[当前聚焦章节]",
		"第50章《风起第50章》",
		"第65章《风起第65章》",
		"第91章《风起第91章》",
		"第100章《风起第100章》",
		"已省略第11-34章，共24章",
		"已省略第66-90章，共25章",
	} {
		if !strings.Contains(ctxText, want) {
			t.Fatalf("BuildAssistantContext missing %q", want)
		}
	}
	for _, omitted := range []string{"第11章《风起第11章》", "第34章《风起第34章》", "第66章《风起第66章》", "第90章《风起第90章》"} {
		if strings.Contains(ctxText, omitted) {
			t.Fatalf("BuildAssistantContext should omit %q", omitted)
		}
	}

	// 2. Boundary: 60-chapter novel must NOT be truncated.
	proj60, _ := seedNovelWithChapters(t, st, "六十章边界测试", "总纲", "设定", 60)
	manifest60, err := tools.CallTool(context.Background(), "workspace_manifest", map[string]any{
		"novel_id": proj60.ID,
	})
	if err != nil {
		t.Fatalf("workspace_manifest (60 ch) failed: %v", err)
	}
	if strings.Contains(manifest60, "已启用焦点窗口截断") || !strings.Contains(manifest60, "第30章《风起第30章》") {
		t.Fatalf("60-chapter novel must not be truncated")
	}
	ctx60, err := svc.BuildAssistantContext(store.AssistantContextRef{NovelID: proj60.ID})
	if err != nil {
		t.Fatalf("BuildAssistantContext (60 ch) failed: %v", err)
	}
	if strings.Contains(ctx60, "已启用焦点窗口截断") || !strings.Contains(ctx60, "第30章《风起第30章》") {
		t.Fatalf("BuildAssistantContext for 60-chapter novel must not be truncated")
	}
}
