package service_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type scriptLLM struct {
	mu       sync.Mutex
	handler  func(ctx context.Context, callIdx int, msgs []llm.Message, onDelta func(string) error) (string, error)
	calls    int
	captured [][]llm.Message
}

func (s *scriptLLM) StreamChat(ctx context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	s.mu.Lock()
	idx := s.calls
	s.calls++
	msgs := make([]llm.Message, len(opts.Messages))
	copy(msgs, opts.Messages)
	s.captured = append(s.captured, msgs)
	h := s.handler
	s.mu.Unlock()
	return h(ctx, idx, msgs, onDelta)
}

func (s *scriptLLM) chapterRewriteCalls() [][]llm.Message {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out [][]llm.Message
	for _, msgs := range s.captured {
		if len(msgs) >= 2 && strings.Contains(msgs[0].Content, "资深小说作家与精修编辑") {
			out = append(out, msgs)
		}
	}
	return out
}

func copyDirRecursive(t *testing.T, src, dst string) {
	t.Helper()
	err := filepath.WalkDir(src, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		_, cpErr := io.Copy(out, in)
		closeErr := out.Close()
		if cpErr != nil {
			return cpErr
		}
		return closeErr
	})
	if err != nil {
		t.Fatalf("copyDirRecursive: %v", err)
	}
}

func waitJobStatus(t *testing.T, svc *service.Service, novelID, jobID string, wantStatuses ...string) model.RewriteJob {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		job, err := svc.GetRewriteJob(novelID, jobID)
		if err == nil && slices.Contains(wantStatuses, job.Status) && !svc.IsRewriteJobWorkerActive(jobID) {
			return job
		}
		time.Sleep(15 * time.Millisecond)
	}
	job, _ := svc.GetRewriteJob(novelID, jobID)
	t.Fatalf("timed out waiting for job %s to reach %v (current status=%q active=%v)", jobID, wantStatuses, job.Status, svc.IsRewriteJobWorkerActive(jobID))
	return model.RewriteJob{}
}

func TestBatchRewrite_REWGATE02_SerialRelayPrefixCacheRestartAndAtomicApplyUndo(t *testing.T) {
	dir1 := t.TempDir()
	st1, err := store.New(dir1)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := st1.GetSettings()
	if err != nil {
		t.Fatal(err)
	}
	cfg.RAG = model.DefaultRAGConfig()
	cfg.RAG.Enabled = true
	if _, err := st1.SaveSettings(cfg); err != nil {
		t.Fatal(err)
	}

	world, err := st1.SaveWorld(model.WorldBible{
		Name:        "星海旧城",
		Genre:       "悬疑科幻",
		GlobalRules: "午夜钟鸣后轨道电梯封锁。",
	})
	if err != nil {
		t.Fatal(err)
	}
	char, err := st1.SaveCharacter(model.CharacterCard{
		Name:        "沈砚",
		Description: "调查官",
		Personality: "寡言果决",
	})
	if err != nil {
		t.Fatal(err)
	}
	p, err := st1.SaveNovel(model.NovelProject{
		Title:        "钟楼四夜",
		StyleGuide:   "冷峻克制，画面具象。",
		Bible:        "怀表暗藏轨道密钥。",
		OutlineMD:    "四章连贯破案线。",
		WorldID:      world.ID,
		CharacterIDs: []string{char.ID},
		RAGBindings:  []model.RAGBinding{{KBID: "kb_lore", KBName: "旧城考据", Role: "lore"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	origBodies := []string{
		"旧第一章正文：沈砚踏入旧城雾巷，手握怀表。",
		"旧第二章正文：档案室断电，沈砚听到楼上脚步声。",
		"旧第三章正文：钟楼顶层风雪交加，黑衣人现身。",
		"旧第四章正文：轨道电梯重启，真相浮出水面。",
	}
	p, chs, err := st1.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "雾巷初抵", ContentMD: origBodies[0], Summary: "旧第一章摘要"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "断电档案", ContentMD: origBodies[1], Summary: "旧第二章摘要"},
		{ProjectID: p.ID, ChapterNo: 3, Title: "钟楼对峙", ContentMD: origBodies[2], Summary: "旧第三章摘要"},
		{ProjectID: p.ID, ChapterNo: 4, Title: "轨道黎明", ContentMD: origBodies[3], Summary: "旧第四章摘要"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	preRev := p.Revision

	// Mock RAG server to verify every chapter excludes its own source key.
	var ragMu sync.Mutex
	var ragExcludes [][]string
	ragSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var env struct {
			ActionOrPath string `json:"actionOrPath"`
			Payload      string `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&env)
		var sr rag.SearchRequest
		_ = json.Unmarshal([]byte(env.Payload), &sr)
		ragMu.Lock()
		ragExcludes = append(ragExcludes, append([]string(nil), sr.ExcludeSourceKeys...))
		ragMu.Unlock()

		var hits []rag.Hit
		hits = append(hits, rag.Hit{ID: "h_lore", KBID: "kb_lore", Title: "旧城钟楼志", SourceKey: "lore/belltower.md", Content: "钟楼建于1909年。", Score: 0.9})
		for _, ch := range chs {
			// Inject a simulated self-recall leak for every chapter; local filter must drop current chapter.
			hits = append(hits, rag.Hit{ID: "self_" + ch.ID, KBID: "kb_lore", Title: ch.Title, SourceKey: "chapters/" + ch.ID + ".md", Content: "SELF_LEAK_" + ch.ID, Score: 0.99})
		}
		out, _ := json.Marshal(rag.SearchResponse{OK: true, Engine: "hybrid", Hits: hits})
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "statusCode": 200, "output": string(out)})
	}))
	defer ragSrv.Close()

	// Phase 1 LLM: completes Chapter 1 & Chapter 2 (body + summary), then blocks on Chapter 3
	// so we can snapshot the exact on-disk "running" state to simulate an abrupt process restart.
	ch3Entered := make(chan struct{})
	releaseCh3 := make(chan struct{})
	ai1 := &scriptLLM{
		handler: func(ctx context.Context, _ int, msgs []llm.Message, onDelta func(string) error) (string, error) {
			sys := msgs[0].Content
			user := msgs[1].Content
			if strings.Contains(sys, "200字以内的本章剧情摘要") {
				if strings.Contains(user, "NEW_CH1_TAIL") {
					return "NEW_CH1_SUMMARY_雾巷拾获铜钥匙", nil
				}
				return "NEW_CH2_SUMMARY_档案室发现红漆密道", nil
			}
			switch {
			case strings.Contains(user, "第 1 章"):
				out := "重写第一章正文。NEW_CH1_TAIL_铜钥匙滚落石阶。"
				if onDelta != nil {
					_ = onDelta(out)
				}
				return out, nil
			case strings.Contains(user, "第 2 章"):
				out := "重写第二章正文。NEW_CH2_TAIL_红漆密道在书架后无声开启。"
				if onDelta != nil {
					_ = onDelta(out)
				}
				return out, nil
			case strings.Contains(user, "第 3 章"):
				close(ch3Entered)
				select {
				case <-releaseCh3:
				case <-ctx.Done():
					return "", ctx.Err()
				}
				return "", context.Canceled
			default:
				return "unexpected", nil
			}
		},
	}

	svc1 := service.New(st1, ai1)
	svc1.RAG = rag.NewClient(ragSrv.URL, "sec", "story-studio")
	t.Cleanup(func() { svc1.CloseRewriteJobs() })

	job, err := svc1.CreateRewriteJob(context.Background(), p.ID, service.CreateRewriteJobRequest{
		Revision:            p.Revision,
		ChapterIDs:          []string{chs[0].ID, chs[1].ID, chs[2].ID, chs[3].ID},
		ReviewPolicy:        model.RewritePolicyAutoStageAll,
		Presets:             []string{model.RewritePresetPolishProse, model.RewritePresetPacingTighten},
		GlobalInstruction:   "全批统一第三人称冷峻视角，增强感官描写。",
		PreserveConstraints: "必须保留怀表暗藏轨道密钥的核心线索。",
		UseNextAnchor:       true,
		AutoSummary:         true,
	})
	if err != nil {
		t.Fatalf("CreateRewriteJob failed: %v", err)
	}

	select {
	case <-ch3Entered:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for chapter 3 to start before simulated crash")
	}

	// Verify on-disk state right before crash: job is running, ch1 & ch2 are ready_for_review, ch3 is generating.
	midJob, err := st1.GetRewriteJob(p.ID, job.ID)
	if err != nil {
		t.Fatal(err)
	}
	if midJob.Status != model.RewriteStatusRunning ||
		midJob.Items[0].Status != model.RewriteItemReadyForReview ||
		midJob.Items[1].Status != model.RewriteItemReadyForReview ||
		midJob.Items[2].Status != model.RewriteItemGenerating {
		t.Fatalf("unexpected pre-crash job state: status=%s items=%+v", midJob.Status, midJob.Items)
	}

	// Snapshot exact on-disk directory into dir2 to simulate hard crash + restart.
	dir2 := t.TempDir()
	copyDirRecursive(t, dir1, dir2)
	close(releaseCh3)
	svc1.CloseRewriteJobs()

	// Phase 2: Boot fresh Store + Service on dir2 (startup self-healing).
	st2, err := store.New(dir2)
	if err != nil {
		t.Fatalf("store.New after restart failed: %v", err)
	}
	recovered, err := st2.GetRewriteJob(p.ID, job.ID)
	if err != nil {
		t.Fatal(err)
	}
	if recovered.Status != model.RewriteStatusPausedOnError {
		t.Fatalf("expected startup self-healing to paused_on_error, got %q", recovered.Status)
	}
	if recovered.Items[0].Status != model.RewriteItemReadyForReview || recovered.Items[1].Status != model.RewriteItemReadyForReview {
		t.Fatalf("chapters 1 & 2 must be preserved after restart, got %+v", recovered.Items)
	}
	if recovered.Items[2].Status != model.RewriteItemPending || recovered.Items[3].Status != model.RewriteItemPending {
		t.Fatalf("chapters 3 & 4 must be pending for resume, got %+v", recovered.Items)
	}

	ai2 := &scriptLLM{
		handler: func(_ context.Context, _ int, msgs []llm.Message, onDelta func(string) error) (string, error) {
			sys := msgs[0].Content
			user := msgs[1].Content
			if strings.Contains(sys, "200字以内的本章剧情摘要") {
				if strings.Contains(user, "NEW_CH3_TAIL") {
					return "NEW_CH3_SUMMARY_钟楼揭穿黑衣人真实身份", nil
				}
				return "NEW_CH4_SUMMARY_轨道黎明重启真相大白", nil
			}
			switch {
			case strings.Contains(user, "第 3 章"):
				out := "重写第三章正文。NEW_CH3_TAIL_怀表嵌入钟盘发出低沉轰鸣。"
				if onDelta != nil {
					_ = onDelta(out)
				}
				return out, nil
			case strings.Contains(user, "第 4 章"):
				out := "重写第四章正文。NEW_CH4_END_曙光穿透云层。"
				if onDelta != nil {
					_ = onDelta(out)
				}
				return out, nil
			default:
				return "", errors.New("unexpected chapter call after resume")
			}
		},
	}

	svc2 := service.New(st2, ai2)
	svc2.RAG = rag.NewClient(ragSrv.URL, "sec", "story-studio")
	t.Cleanup(func() { svc2.CloseRewriteJobs() })

	if _, err := svc2.ResumeRewriteJob(p.ID, job.ID); err != nil {
		t.Fatalf("ResumeRewriteJob failed: %v", err)
	}
	readyJob := waitJobStatus(t, svc2, p.ID, job.ID, model.RewriteStatusReadyToApply)
	for i, it := range readyJob.Items {
		if it.Status != model.RewriteItemReadyForReview {
			t.Fatalf("item %d expected ready_for_review, got %q", i, it.Status)
		}
	}

	// Collect all 4 chapter rewrite LLM calls (ch1 & ch2 from ai1, ch3 & ch4 from ai2).
	c1 := ai1.chapterRewriteCalls()
	c2 := ai2.chapterRewriteCalls()
	if len(c1) < 2 || len(c2) != 2 {
		t.Fatalf("expected >=2 calls before restart and 2 calls after resume, got %d and %d", len(c1), len(c2))
	}
	fourChapters := [][]llm.Message{c1[0], c1[1], c2[0], c2[1]}

	// 1) Byte-identical system prefix SHA256 across all 4 chapters (even across restart!).
	var baseSysHash string
	for i, msgs := range fourChapters {
		sum := sha256.Sum256([]byte(msgs[0].Content))
		h := hex.EncodeToString(sum[:])
		if i == 0 {
			baseSysHash = h
		} else if h != baseSysHash {
			t.Fatalf("chapter %d system prompt SHA256 drifted: got %s want %s", i+1, h, baseSysHash)
		}
		// Batch rules must live in system prefix.
		if !strings.Contains(msgs[0].Content, "全批统一第三人称冷峻视角") || !strings.Contains(msgs[0].Content, "必须保留怀表暗藏轨道密钥的核心线索") {
			t.Fatalf("chapter %d system prefix missing batch-wide rules", i+1)
		}
		// Current chapter self-recall must NEVER appear in user prompt.
		if strings.Contains(msgs[1].Content, "SELF_LEAK_"+chs[i].ID) {
			t.Fatalf("chapter %d leaked self-recall RAG hit into user prompt", i+1)
		}
	}

	// 2) Serial relay verification: ch2 receives ch1 new tail+summary; ch3 receives ch2 new tail+summary (across restart!); ch4 receives ch3 new tail+summary.
	if !strings.Contains(fourChapters[1][1].Content, "NEW_CH1_TAIL_铜钥匙滚落石阶") || !strings.Contains(fourChapters[1][1].Content, "NEW_CH1_SUMMARY_雾巷拾获铜钥匙") {
		t.Fatalf("ch2 user prompt missing ch1 rewritten tail/summary:\n%s", fourChapters[1][1].Content)
	}
	if !strings.Contains(fourChapters[2][1].Content, "NEW_CH2_TAIL_红漆密道在书架后无声开启") || !strings.Contains(fourChapters[2][1].Content, "NEW_CH2_SUMMARY_档案室发现红漆密道") {
		t.Fatalf("ch3 user prompt missing ch2 rewritten tail/summary after restart:\n%s", fourChapters[2][1].Content)
	}
	if !strings.Contains(fourChapters[3][1].Content, "NEW_CH3_TAIL_怀表嵌入钟盘发出低沉轰鸣") || !strings.Contains(fourChapters[3][1].Content, "NEW_CH3_SUMMARY_钟楼揭穿黑衣人真实身份") {
		t.Fatalf("ch4 user prompt missing ch3 rewritten tail/summary:\n%s", fourChapters[3][1].Content)
	}

	// Verify RAG wire requests excluded each chapter's own source key.
	ragMu.Lock()
	if len(ragExcludes) < 4 {
		ragMu.Unlock()
		t.Fatalf("expected at least 4 RAG requests, got %d", len(ragExcludes))
	}
	for _, ch := range chs {
		want := "chapters/" + ch.ID + ".md"
		found := false
		for _, ex := range ragExcludes {
			if slices.Contains(ex, want) {
				found = true
				break
			}
		}
		if !found {
			ragMu.Unlock()
			t.Fatalf("RAG never excluded current chapter %q; seen=%v", want, ragExcludes)
		}
	}
	ragMu.Unlock()

	// 3) Single-transaction batch Apply -> 1 Revision increment + 1 undo log.
	beforeUndos, _ := filepath.Glob(filepath.Join(dir2, "novels", p.ID, "undo-*.json"))
	applyRes, err := svc2.ApplyRewriteJob(p.ID, job.ID, service.ApplyRewriteJobRequest{})
	if err != nil {
		t.Fatalf("ApplyRewriteJob failed: %v", err)
	}
	if applyRes.Job.Status != model.RewriteStatusCompleted {
		t.Fatalf("expected completed job after full batch apply, got %q", applyRes.Job.Status)
	}
	if applyRes.Project.Revision != preRev+1 {
		t.Fatalf("expected single revision increment %d -> %d, got %d", preRev, preRev+1, applyRes.Project.Revision)
	}
	afterUndos, _ := filepath.Glob(filepath.Join(dir2, "novels", p.ID, "undo-*.json"))
	if len(afterUndos) != len(beforeUndos)+1 {
		t.Fatalf("expected exactly 1 new undo log for 4-chapter batch apply, before=%d after=%d", len(beforeUndos), len(afterUndos))
	}

	afterApply, err := st2.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(afterApply.Chapters[0].ContentMD, "NEW_CH1_TAIL") ||
		!strings.Contains(afterApply.Chapters[1].ContentMD, "NEW_CH2_TAIL") ||
		!strings.Contains(afterApply.Chapters[2].ContentMD, "NEW_CH3_TAIL") ||
		!strings.Contains(afterApply.Chapters[3].ContentMD, "NEW_CH4_END") {
		t.Fatalf("not all 4 chapters were persisted on batch apply")
	}
	if afterApply.Chapters[1].Summary != "NEW_CH2_SUMMARY_档案室发现红漆密道" || afterApply.Chapters[1].SummaryStale {
		t.Fatalf("expected fresh non-stale summary on applied chapter 2, got summary=%q stale=%v", afterApply.Chapters[1].Summary, afterApply.Chapters[1].SummaryStale)
	}

	// 4) One-click undo restores ALL 4 chapters in a single transaction!
	undoPlan, err := svc2.Preview(context.Background(), p.ID, service.Request{
		Kind:     "undo",
		Revision: applyRes.Project.Revision,
	})
	if err != nil {
		t.Fatalf("undo preview failed: %v", err)
	}
	if _, _, err := st2.CommitReviewed(undoPlan.Project, undoPlan.Chapters, undoPlan.Remove, undoPlan.Sources); err != nil {
		t.Fatalf("undo commit failed: %v", err)
	}
	restored, err := st2.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	for i, orig := range origBodies {
		if restored.Chapters[i].ContentMD != orig {
			t.Fatalf("chapter %d not restored by single undo: got %q want %q", i+1, restored.Chapters[i].ContentMD, orig)
		}
	}
}

func TestBatchRewrite_REWGATE03_ThreeWayConflictAndBookMutationLock(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "并发冲突测试"})
	if err != nil {
		t.Fatal(err)
	}
	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "第一章", ContentMD: "第一章原稿"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "第二章", ContentMD: "第二章原稿基线"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	ch2Started := make(chan struct{})
	releaseCh2 := make(chan struct{})
	ai := &scriptLLM{
		handler: func(ctx context.Context, _ int, msgs []llm.Message, _ func(string) error) (string, error) {
			if strings.Contains(msgs[1].Content, "第 1 章") {
				return "第一章AI重写稿", nil
			}
			close(ch2Started)
			select {
			case <-releaseCh2:
			case <-ctx.Done():
				return "", ctx.Err()
			}
			return "第二章AI重写候选稿", nil
		},
	}

	svc := service.New(st, ai)
	t.Cleanup(func() { svc.CloseRewriteJobs() })

	job1, err := svc.CreateRewriteJob(context.Background(), p.ID, service.CreateRewriteJobRequest{
		Revision:     p.Revision,
		ChapterIDs:   []string{chs[0].ID, chs[1].ID},
		ReviewPolicy: model.RewritePolicyAutoStageAll,
	})
	if err != nil {
		t.Fatalf("CreateRewriteJob job1 failed: %v", err)
	}

	select {
	case <-ch2Started:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for ch2 generation to start")
	}

	// 1) Concurrent second RewriteJob on the same novel must be rejected by BookMutationLock (409).
	_, err = svc.CreateRewriteJob(context.Background(), p.ID, service.CreateRewriteJobRequest{
		Revision:   p.Revision,
		ChapterIDs: []string{chs[0].ID},
	})
	var lockErr *service.BookLockConflictError
	if !errors.As(err, &lockErr) || !errors.Is(err, store.ErrConflict) {
		t.Fatalf("expected BookLockConflictError wrapping ErrConflict, got: %v", err)
	}

	// 2) Manually edit chapter 2 on disk while job1 is generating it (simulating Autosave).
	curNovel, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	editedCh2 := curNovel.Chapters[1]
	editedCh2.ContentMD = "作者在重写期间手动保存的新第二章手稿"
	if _, _, err := st.Commit(curNovel.Project, []model.NovelChapter{editedCh2}, nil); err != nil {
		t.Fatalf("manual draft commit failed: %v", err)
	}

	close(releaseCh2)
	waitJobStatus(t, svc, p.ID, job1.ID, model.RewriteStatusReadyToApply)

	// 3) Apply must refuse overwrite with *RewriteConflictError carrying full 3-way payload.
	_, err = svc.ApplyRewriteJob(p.ID, job1.ID, service.ApplyRewriteJobRequest{})
	var conflictErr *service.RewriteConflictError
	if !errors.As(err, &conflictErr) || !errors.Is(err, store.ErrConflict) {
		t.Fatalf("expected RewriteConflictError wrapping ErrConflict, got: %v", err)
	}
	if len(conflictErr.Conflicts) != 1 {
		t.Fatalf("expected 1 conflict chapter, got %d", len(conflictErr.Conflicts))
	}
	c := conflictErr.Conflicts[0]
	if c.ChapterID != chs[1].ID ||
		c.Base != "第二章原稿基线" ||
		c.Current != "作者在重写期间手动保存的新第二章手稿" ||
		c.Candidate != "第二章AI重写候选稿" {
		t.Fatalf("3-way conflict payload mismatch: %+v", c)
	}

	// Verify disk manuscript was NOT overwritten (neither ch1 nor ch2).
	afterReject, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterReject.Chapters[0].ContentMD != "第一章原稿" || afterReject.Chapters[1].ContentMD != "作者在重写期间手动保存的新第二章手稿" {
		t.Fatalf("rejected apply must not mutate any chapter on disk: ch1=%q ch2=%q", afterReject.Chapters[0].ContentMD, afterReject.Chapters[1].ContentMD)
	}

	// 4) Explicit force_resolve (keep_current for ch2) applies ch1 cleanly, preserves ch2 manual edit, and releases BookMutationLock.
	resolved, err := svc.ApplyRewriteJob(p.ID, job1.ID, service.ApplyRewriteJobRequest{
		ForceResolve: map[string]string{chs[1].ID: "keep_current"},
	})
	if err != nil {
		t.Fatalf("force_resolve apply failed: %v", err)
	}
	if resolved.Job.Status != model.RewriteStatusCompleted {
		t.Fatalf("expected completed job after resolve, got %q", resolved.Job.Status)
	}
	finalNovel, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if finalNovel.Chapters[0].ContentMD != "第一章AI重写稿" || finalNovel.Chapters[1].ContentMD != "作者在重写期间手动保存的新第二章手稿" {
		t.Fatalf("unexpected final chapters after force_resolve: %+v", finalNovel.Chapters)
	}

	// Lock is released: a new job can now be created.
	job2, err := svc.CreateRewriteJob(context.Background(), p.ID, service.CreateRewriteJobRequest{
		Revision:   finalNovel.Project.Revision,
		ChapterIDs: []string{chs[0].ID},
	})
	if err != nil {
		t.Fatalf("expected new job allowed after previous completed, got: %v", err)
	}
	if _, err := svc.CancelRewriteJob(p.ID, job2.ID); err != nil {
		t.Fatalf("cancel job2 failed: %v", err)
	}
}

func TestBatchRewrite_StepByStepRetryAndLongChapterSegmentation(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "逐章审阅与超长章测试", StyleGuide: "克制凝练"})
	if err != nil {
		t.Fatal(err)
	}
	// Create a >6000-rune chapter to verify automatic segmentation keeps byte-stable system prefix.
	longPara := strings.Repeat("夜雨敲打青石瓦檐，灯火在湿润空气中晕开淡黄光圈。", 45) // ~1125 runes
	longBody := strings.Join([]string{longPara, longPara, longPara, longPara, longPara, longPara}, "\n\n")
	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "超长第一章", ContentMD: longBody},
		{ProjectID: p.ID, ChapterNo: 2, Title: "短第二章", ContentMD: "第二章原始短正文。"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var segCalls int
	ai := &scriptLLM{
		handler: func(_ context.Context, _ int, msgs []llm.Message, _ func(string) error) (string, error) {
			if strings.Contains(msgs[1].Content, "第 1 章") {
				segCalls++
				return "重写片段_" + string(rune('A'+segCalls-1)), nil
			}
			if strings.Contains(msgs[1].Content, "强化结尾悬念") {
				return "重试后的第二章重写正文", nil
			}
			return "初版第二章重写正文", nil
		},
	}

	svc := service.New(st, ai)
	t.Cleanup(func() { svc.CloseRewriteJobs() })

	job, err := svc.CreateRewriteJob(context.Background(), p.ID, service.CreateRewriteJobRequest{
		Revision:          p.Revision,
		ChapterIDs:        []string{chs[0].ID, chs[1].ID},
		ReviewPolicy:      model.RewritePolicyStepByStep,
		GlobalInstruction: "统一电影感镜头描写",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Step-by-step pauses after chapter 1 for review.
	pausedJob := waitJobStatus(t, svc, p.ID, job.ID, model.RewriteStatusPausedForReview)
	if pausedJob.Items[0].Status != model.RewriteItemReadyForReview || pausedJob.Items[1].Status != model.RewriteItemPending {
		t.Fatalf("unexpected step_by_step state after ch1: %+v", pausedJob.Items)
	}
	if segCalls < 2 {
		t.Fatalf("expected >6000-rune chapter to split into >=2 LLM segments, got %d calls", segCalls)
	}

	// Verify all segments of ch1 had byte-identical system prompt.
	calls := ai.chapterRewriteCalls()
	for i := 1; i < len(calls); i++ {
		if calls[i][0].Content != calls[0][0].Content {
			t.Fatalf("long chapter segment %d drifted system prompt", i)
		}
	}

	// Applying chapter 1 in step_by_step mode automatically wakes chapter 2!
	if _, err := svc.ApplyRewriteJob(p.ID, job.ID, service.ApplyRewriteJobRequest{ChapterIDs: []string{chs[0].ID}}); err != nil {
		t.Fatalf("apply ch1 failed: %v", err)
	}
	waitJobStatus(t, svc, p.ID, job.ID, model.RewriteStatusPausedForReview)

	// Retry chapter 2 with custom chapter note.
	note := "强化结尾悬念"
	if _, err := svc.RetryRewriteChapter(p.ID, job.ID, chs[1].ID, service.RetryRewriteChapterRequest{ChapterNote: &note}); err != nil {
		t.Fatalf("RetryRewriteChapter failed: %v", err)
	}
	waitJobStatus(t, svc, p.ID, job.ID, model.RewriteStatusPausedForReview)

	diff, err := svc.GetRewriteChapterDiff(p.ID, job.ID, chs[1].ID)
	if err != nil {
		t.Fatalf("GetRewriteChapterDiff failed: %v", err)
	}
	if diff.Candidate != "重试后的第二章重写正文" || diff.HasConflict || len(diff.Blocks) == 0 {
		t.Fatalf("unexpected diff after retry: %+v", diff)
	}

	// Apply chapter 2 -> job completes.
	res, err := svc.ApplyRewriteJob(p.ID, job.ID, service.ApplyRewriteJobRequest{ChapterIDs: []string{chs[1].ID}})
	if err != nil {
		t.Fatalf("apply ch2 failed: %v", err)
	}
	if res.Job.Status != model.RewriteStatusCompleted {
		t.Fatalf("expected completed job after ch2 apply, got %q", res.Job.Status)
	}
}
