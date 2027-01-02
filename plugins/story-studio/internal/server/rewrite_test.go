package server_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type dynamicLLM struct {
	mu       sync.Mutex
	fn       func(ctx context.Context, msgs []llm.Message, onDelta func(string) error) (string, error)
	captured [][]llm.Message
}

func (d *dynamicLLM) StreamChat(ctx context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	d.mu.Lock()
	msgs := make([]llm.Message, len(opts.Messages))
	copy(msgs, opts.Messages)
	d.captured = append(d.captured, msgs)
	fn := d.fn
	d.mu.Unlock()
	return fn(ctx, msgs, onDelta)
}

func (d *dynamicLLM) chapterCalls() [][]llm.Message {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out [][]llm.Message
	for _, msgs := range d.captured {
		if len(msgs) >= 2 && strings.Contains(msgs[0].Content, "资深小说作家与精修编辑") {
			out = append(out, msgs)
		}
	}
	return out
}

func copyDirServerTest(t *testing.T, src, dst string) {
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
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(target, b, 0o600)
	})
	if err != nil {
		t.Fatal(err)
	}
}

func doRewriteJSON(t *testing.T, method, url string, payload any) (*http.Response, []byte) {
	t.Helper()
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		t.Fatal(err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(res.Body)
	res.Body.Close()
	return res, raw
}

func TestServerRewriteJobs_REWGATE02_REST_SSE_RestartAndAtomicUndo(t *testing.T) {
	dir1 := t.TempDir()
	st1, err := store.New(dir1)
	if err != nil {
		t.Fatal(err)
	}
	p, err := st1.SaveNovel(model.NovelProject{
		Title:      "雨夜四章",
		StyleGuide: "冷静克制",
		Bible:      "怀表是核心道具",
		OutlineMD:  "四章悬疑主线",
	})
	if err != nil {
		t.Fatal(err)
	}
	origs := []string{"原1正文", "原2正文", "原3正文", "原4正文"}
	p, chs, err := st1.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "一", ContentMD: origs[0], Summary: "旧1摘要"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "二", ContentMD: origs[1], Summary: "旧2摘要"},
		{ProjectID: p.ID, ChapterNo: 3, Title: "三", ContentMD: origs[2], Summary: "旧3摘要"},
		{ProjectID: p.ID, ChapterNo: 4, Title: "四", ContentMD: origs[3], Summary: "旧4摘要"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	preRev := p.Revision

	ch3Started := make(chan struct{})
	releaseCh3 := make(chan struct{})
	ai1 := &dynamicLLM{
		fn: func(ctx context.Context, msgs []llm.Message, onDelta func(string) error) (string, error) {
			if strings.Contains(msgs[0].Content, "200字以内的本章剧情摘要") {
				if strings.Contains(msgs[1].Content, "TAIL1") {
					return "SUM1_新摘要", nil
				}
				return "SUM2_新摘要", nil
			}
			switch {
			case strings.Contains(msgs[1].Content, "第 1 章"):
				if onDelta != nil {
					_ = onDelta("重写1_")
				}
				return "重写1_TAIL1_铁门轻响", nil
			case strings.Contains(msgs[1].Content, "第 2 章"):
				if onDelta != nil {
					_ = onDelta("重写2_")
				}
				return "重写2_TAIL2_密室灯亮", nil
			default:
				close(ch3Started)
				select {
				case <-releaseCh3:
				case <-ctx.Done():
					return "", ctx.Err()
				}
				return "", context.Canceled
			}
		},
	}

	svc1 := service.New(st1, ai1)
	t.Cleanup(func() { svc1.CloseRewriteJobs() })
	srv1 := server.New(svc1, server.Options{})
	ts1 := httptest.NewServer(srv1.Handler())
	defer ts1.Close()

	// 1. Create batch rewrite job via REST (202 Accepted).
	res, raw := doRewriteJSON(t, http.MethodPost, ts1.URL+"/api/novels/"+p.ID+"/rewrite-jobs", map[string]any{
		"revision":             p.Revision,
		"chapter_ids":          []string{chs[0].ID, chs[1].ID, chs[2].ID, chs[3].ID},
		"review_policy":        "auto_stage_all",
		"presets":              []string{"polish_prose"},
		"global_instruction":   "全批统一去AI味",
		"preserve_constraints": "保留怀表道具",
		"use_next_anchor":      true,
		"auto_summary":         true,
	})
	if res.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d: %s", res.StatusCode, string(raw))
	}
	var created model.RewriteJob
	if err := json.Unmarshal(raw, &created); err != nil {
		t.Fatal(err)
	}

	select {
	case <-ch3Started:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for chapter 3 start")
	}

	// Simulate restart by snapshotting disk directory while running.
	dir2 := t.TempDir()
	copyDirServerTest(t, dir1, dir2)
	close(releaseCh3)
	svc1.CloseRewriteJobs()

	st2, err := store.New(dir2)
	if err != nil {
		t.Fatal(err)
	}
	ai2 := &dynamicLLM{
		fn: func(_ context.Context, msgs []llm.Message, onDelta func(string) error) (string, error) {
			if strings.Contains(msgs[0].Content, "200字以内的本章剧情摘要") {
				if strings.Contains(msgs[1].Content, "TAIL3") {
					return "SUM3_新摘要", nil
				}
				return "SUM4_新摘要", nil
			}
			if strings.Contains(msgs[1].Content, "第 3 章") {
				if onDelta != nil {
					_ = onDelta("重写3_TAIL3_钟声停歇")
				}
				return "重写3_TAIL3_钟声停歇", nil
			}
			if onDelta != nil {
				_ = onDelta("重写4_TAIL4_真相大白")
			}
			return "重写4_TAIL4_真相大白", nil
		},
	}
	svc2 := service.New(st2, ai2)
	t.Cleanup(func() { svc2.CloseRewriteJobs() })
	srv2 := server.New(svc2, server.Options{})
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	// Verify GET /rewrite-jobs/{jobId} shows self-healed paused_on_error.
	res, raw = doRewriteJSON(t, http.MethodGet, ts2.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+created.ID, nil)
	if res.StatusCode != 200 {
		t.Fatalf("get recovered job failed: %d %s", res.StatusCode, string(raw))
	}
	var recovered model.RewriteJob
	_ = json.Unmarshal(raw, &recovered)
	if recovered.Status != model.RewriteStatusPausedOnError {
		t.Fatalf("expected paused_on_error after restart, got %q", recovered.Status)
	}

	// Subscribe to SSE before resuming, then resume via /control.
	sseDone := make(chan string, 1)
	sseReady := make(chan struct{})
	go func() {
		req, _ := http.NewRequest(http.MethodGet, ts2.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+created.ID+"/events", nil)
		req.Header.Set("Accept", "text/event-stream")
		// Wait until resume starts worker so SSE receives live chapter_start / delta / chapter_ready / job_done.
		<-sseReady
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			sseDone <- ""
			return
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		sseDone <- string(b)
	}()

	res, raw = doRewriteJSON(t, http.MethodPost, ts2.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+created.ID+"/control", map[string]string{"action": "resume"})
	close(sseReady)
	if res.StatusCode != 200 {
		t.Fatalf("resume failed: %d %s", res.StatusCode, string(raw))
	}

	select {
	case sseRaw := <-sseDone:
		events := parseSSEStream(sseRaw)
		sawSnapshot := false
		sawDone := false
		for _, ev := range events {
			if ev.Name == "snapshot" {
				sawSnapshot = true
			}
			if ev.Name == "job_done" {
				sawDone = true
			}
		}
		if !sawSnapshot || !sawDone {
			t.Fatalf("expected SSE snapshot and job_done events, got raw:\n%s", sseRaw)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for SSE stream to complete")
	}

	// Verify system prefix SHA256 identical across all 4 chapters & ch3 received ch2 new tail/summary.
	all4 := append(ai1.chapterCalls()[:2], ai2.chapterCalls()...)
	if len(all4) != 4 {
		t.Fatalf("expected 4 chapter calls, got %d", len(all4))
	}
	h0 := sha256.Sum256([]byte(all4[0][0].Content))
	for i := 1; i < 4; i++ {
		hi := sha256.Sum256([]byte(all4[i][0].Content))
		if hex.EncodeToString(hi[:]) != hex.EncodeToString(h0[:]) {
			t.Fatalf("system prefix hash mismatch on chapter %d", i+1)
		}
	}
	if !strings.Contains(all4[2][1].Content, "TAIL2_密室灯亮") || !strings.Contains(all4[2][1].Content, "SUM2_新摘要") {
		t.Fatalf("ch3 prompt missing ch2 new tail/summary: %s", all4[2][1].Content)
	}

	// Check diff endpoint for chapter 2.
	res, raw = doRewriteJSON(t, http.MethodGet, ts2.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+created.ID+"/chapters/"+chs[1].ID+"/diff", nil)
	if res.StatusCode != 200 {
		t.Fatalf("diff failed: %d %s", res.StatusCode, string(raw))
	}
	var diff model.RewriteChapterDiff
	_ = json.Unmarshal(raw, &diff)
	if diff.Base != "原2正文" || diff.Candidate != "重写2_TAIL2_密室灯亮" || diff.HasConflict {
		t.Fatalf("unexpected diff payload: %+v", diff)
	}

	// Apply entire batch atomically.
	res, raw = doRewriteJSON(t, http.MethodPost, ts2.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+created.ID+"/apply", map[string]any{})
	if res.StatusCode != 200 {
		t.Fatalf("apply failed: %d %s", res.StatusCode, string(raw))
	}
	var applyOut service.ApplyRewriteJobResult
	_ = json.Unmarshal(raw, &applyOut)
	if applyOut.Project.Revision != preRev+1 || applyOut.Job.Status != model.RewriteStatusCompleted {
		t.Fatalf("expected single revision increment and completed job, got rev=%d status=%s", applyOut.Project.Revision, applyOut.Job.Status)
	}

	// Verify list endpoint returns the job.
	res, raw = doRewriteJSON(t, http.MethodGet, ts2.URL+"/api/novels/"+p.ID+"/rewrite-jobs", nil)
	if res.StatusCode != 200 || !strings.Contains(string(raw), created.ID) {
		t.Fatalf("list jobs unexpected: %d %s", res.StatusCode, string(raw))
	}

	// One-click undo restores all 4 chapters.
	res, raw = doRewriteJSON(t, http.MethodPost, ts2.URL+"/api/novels/"+p.ID+"/preview", map[string]any{
		"kind":     "undo",
		"revision": applyOut.Project.Revision,
	})
	if res.StatusCode != 200 {
		t.Fatalf("undo preview failed: %d %s", res.StatusCode, string(raw))
	}
	var undoPrev struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(raw, &undoPrev)
	res, raw = doRewriteJSON(t, http.MethodPost, ts2.URL+"/api/novels/"+p.ID+"/apply", map[string]string{"token": undoPrev.Token})
	if res.StatusCode != 200 {
		t.Fatalf("undo apply failed: %d %s", res.StatusCode, string(raw))
	}
	finalNovel, err := st2.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	for i, orig := range origs {
		if finalNovel.Chapters[i].ContentMD != orig {
			t.Fatalf("chapter %d not restored after undo: got %q want %q", i+1, finalNovel.Chapters[i].ContentMD, orig)
		}
	}
}

func TestServerRewriteJobs_REWGATE03_DraftConflict409AndConcurrentJob409(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "冲突验收"})
	if err != nil {
		t.Fatal(err)
	}
	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "一", ContentMD: "CH1_BASE"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "二", ContentMD: "CH2_BASE_ORIGINAL"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	ch2Entered := make(chan struct{})
	releaseCh2 := make(chan struct{})
	ai := &dynamicLLM{
		fn: func(ctx context.Context, msgs []llm.Message, _ func(string) error) (string, error) {
			if strings.Contains(msgs[1].Content, "第 1 章") {
				return "CH1_CANDIDATE", nil
			}
			close(ch2Entered)
			select {
			case <-releaseCh2:
			case <-ctx.Done():
				return "", ctx.Err()
			}
			return "CH2_CANDIDATE_REWRITTEN", nil
		},
	}

	svc := service.New(st, ai)
	t.Cleanup(func() { svc.CloseRewriteJobs() })
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Start Job 1.
	res, raw := doRewriteJSON(t, http.MethodPost, ts.URL+"/api/novels/"+p.ID+"/rewrite-jobs", map[string]any{
		"revision":      p.Revision,
		"chapter_ids":   []string{chs[0].ID, chs[1].ID},
		"review_policy": "auto_stage_all",
	})
	if res.StatusCode != http.StatusAccepted {
		t.Fatalf("create job1 failed: %d %s", res.StatusCode, string(raw))
	}
	var job1 model.RewriteJob
	_ = json.Unmarshal(raw, &job1)

	select {
	case <-ch2Entered:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for ch2 start")
	}

	// 2. Concurrent second RewriteJob on the same novel -> 409 Conflict (BookMutationLock).
	res, raw = doRewriteJSON(t, http.MethodPost, ts.URL+"/api/novels/"+p.ID+"/rewrite-jobs", map[string]any{
		"revision":    p.Revision,
		"chapter_ids": []string{chs[0].ID},
	})
	if res.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "BOOK_MUTATION_LOCKED") {
		t.Fatalf("expected 409 BOOK_MUTATION_LOCKED for concurrent job, got %d: %s", res.StatusCode, string(raw))
	}

	// 3. Manually edit chapter 2 via PUT /api/novels/{id}/draft while job1 is generating it.
	curDetail, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	editedCh2 := curDetail.Chapters[1]
	editedCh2.ContentMD = "CH2_MANUAL_EDIT_BY_AUTHOR"
	res, raw = doRewriteJSON(t, http.MethodPut, ts.URL+"/api/novels/"+p.ID+"/draft", model.NovelDetail{
		Project:  curDetail.Project,
		Chapters: []model.NovelChapter{editedCh2},
	})
	if res.StatusCode != 200 {
		t.Fatalf("PUT /draft failed: %d %s", res.StatusCode, string(raw))
	}

	// Let job1 finish generating chapter 2.
	close(releaseCh2)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, b := doRewriteJSON(t, http.MethodGet, ts.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+job1.ID, nil)
		var j model.RewriteJob
		_ = json.Unmarshal(b, &j)
		if j.Status == model.RewriteStatusReadyToApply && !svc.IsRewriteJobWorkerActive(job1.ID) {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// 4. Attempt to apply -> MUST return 409 Conflict with 3-way conflict payload and NOT overwrite disk!
	res, raw = doRewriteJSON(t, http.MethodPost, ts.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+job1.ID+"/apply", map[string]any{})
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict on apply after manual edit, got %d: %s", res.StatusCode, string(raw))
	}
	var errResp struct {
		OK               bool                           `json:"ok"`
		Code             string                         `json:"code"`
		ConflictChapters []model.RewriteConflictChapter `json:"conflict_chapters"`
	}
	if err := json.Unmarshal(raw, &errResp); err != nil {
		t.Fatal(err)
	}
	if errResp.Code != "REWRITE_CONFLICT" || len(errResp.ConflictChapters) != 1 {
		t.Fatalf("unexpected 409 conflict response: %s", string(raw))
	}
	cc := errResp.ConflictChapters[0]
	if cc.ChapterID != chs[1].ID ||
		cc.Base != "CH2_BASE_ORIGINAL" ||
		cc.Current != "CH2_MANUAL_EDIT_BY_AUTHOR" ||
		cc.Candidate != "CH2_CANDIDATE_REWRITTEN" {
		t.Fatalf("3-way conflict payload mismatch: %+v", cc)
	}

	// Verify disk manuscript is completely intact (not overwritten).
	onDisk, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if onDisk.Chapters[0].ContentMD != "CH1_BASE" || onDisk.Chapters[1].ContentMD != "CH2_MANUAL_EDIT_BY_AUTHOR" {
		t.Fatalf("disk manuscript was mutated despite 409 conflict: %+v", onDisk.Chapters)
	}

	// 5. Delete job via DELETE endpoint releases lock and removes job.
	res, raw = doRewriteJSON(t, http.MethodDelete, ts.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+job1.ID, nil)
	if res.StatusCode != 200 {
		t.Fatalf("delete job failed: %d %s", res.StatusCode, string(raw))
	}
	res, _ = doRewriteJSON(t, http.MethodGet, ts.URL+"/api/novels/"+p.ID+"/rewrite-jobs/"+job1.ID, nil)
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", res.StatusCode)
	}
}
