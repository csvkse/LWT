package server_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/importer"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func buildMultipartUpload(t *testing.T, fieldName, filename string, content []byte, extra map[string]string) (*bytes.Buffer, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range extra {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	fw, err := mw.CreateFormFile(fieldName, filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	return &buf, mw.FormDataContentType()
}

func makeSampleChaptersText(count int, withVolume bool) string {
	var sb strings.Builder
	if withVolume {
		sb.WriteString("第一卷 潜龙在渊\n\n")
	}
	for i := 1; i <= count; i++ {
		if withVolume && i == (count/2)+1 {
			sb.WriteString("第二卷 风起云涌\n\n")
		}
		fmt.Fprintf(&sb, "第%d章 章节标题%d\n", i, i)
		fmt.Fprintf(&sb, "这是第%d章的第一段正文内容，用于验证导入分章与合拆。\n", i)
		fmt.Fprintf(&sb, "这是第%d章的第二段正文内容，包含足够的字数避免异常短章告警。风从远方的山谷吹来，带着潮湿的泥土气息，少年握紧手中的长剑，望向天际翻涌的云海，心中暗自下定了决心。\n\n", i)
	}
	return sb.String()
}

// IMP-GATE-02: multi-chapter upload, pagination, preview, merge/split/exclude/rename,
// idempotent commit, private/ isolation, and on-demand body loading (?bodies=none + GET chapter).
func TestImportHTTP_MultiChapterMergeSplitExcludeIdempotent(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &fakeLLM{})
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Multipart upload of 12-chapter novel with volumes.
	raw := []byte(makeSampleChaptersText(12, true))
	body, ct := buildMultipartUpload(t, "file", "星海奇缘.txt", raw, map[string]string{
		"split_strategy": "zh_standard",
	})
	resp, err := http.Post(ts.URL+"/api/novels/import/upload", ct, body)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("upload status=%d body=%s", resp.StatusCode, b)
	}
	var uploaded model.ImportJob
	if err := json.NewDecoder(resp.Body).Decode(&uploaded); err != nil {
		t.Fatal(err)
	}
	if uploaded.Status != model.ImportStatusPreviewReady || uploaded.TotalChapters != 12 {
		t.Fatalf("unexpected upload job: status=%s total=%d", uploaded.Status, uploaded.TotalChapters)
	}

	// 2. Preview pagination: GET /api/novels/import/{jobId}?page=2&page_size=5
	respPage, err := http.Get(fmt.Sprintf("%s/api/novels/import/%s?page=2&page_size=5", ts.URL, uploaded.ID))
	if err != nil {
		t.Fatal(err)
	}
	defer respPage.Body.Close()
	if respPage.StatusCode != http.StatusOK {
		t.Fatalf("page status=%d", respPage.StatusCode)
	}
	var paged model.ImportJob
	if err := json.NewDecoder(respPage.Body).Decode(&paged); err != nil {
		t.Fatal(err)
	}
	if paged.TotalChapters != 12 || len(paged.Chapters) != 5 || paged.Chapters[0].Index != 5 {
		t.Fatalf("unexpected pagination: total=%d len=%d firstIdx=%d", paged.TotalChapters, len(paged.Chapters), paged.Chapters[0].Index)
	}

	// 3. On-demand preview of single staged chapter.
	respCh, err := http.Get(fmt.Sprintf("%s/api/novels/import/%s/chapters/0", ts.URL, uploaded.ID))
	if err != nil {
		t.Fatal(err)
	}
	defer respCh.Body.Close()
	var chPreview struct {
		Index   int    `json:"index"`
		Volume  string `json:"volume"`
		Title   string `json:"title"`
		Content string `json:"content"`
	}
	if err := json.NewDecoder(respCh.Body).Decode(&chPreview); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(chPreview.Content, "这是第1章的第一段正文内容") {
		t.Fatalf("unexpected staged chapter preview: %+v", chPreview)
	}

	// 4. Patch operations: merge_prev (12->11), split_at (11->12), exclude (11 included), rename.
	patch := func(payload map[string]any) model.ImportJob {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/novels/import/"+uploaded.ID+"/chapters", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		if r.StatusCode != http.StatusOK {
			errBody, _ := io.ReadAll(r.Body)
			t.Fatalf("patch %v failed status=%d body=%s", payload, r.StatusCode, errBody)
		}
		var out model.ImportJob
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	afterMerge := patch(map[string]any{"op": "merge_prev", "index": 1})
	if afterMerge.TotalChapters != 11 {
		t.Fatalf("expected 11 chapters after merge_prev, got %d", afterMerge.TotalChapters)
	}
	afterSplit := patch(map[string]any{"op": "split_at", "index": 0, "line_no": 1, "title": "拆分新章"})
	if afterSplit.TotalChapters != 12 {
		t.Fatalf("expected 12 chapters after split_at, got %d", afterSplit.TotalChapters)
	}
	patch(map[string]any{"op": "exclude", "index": 11})
	patch(map[string]any{"op": "rename", "index": 0, "title": "重命名首章", "volume": "第一卷 修订卷"})

	// 5. Commit (create_new).
	commitReq := func(jobID string) store.ImportBatchResult {
		t.Helper()
		b, _ := json.Marshal(map[string]any{
			"target_mode": "create_new",
			"title":       "星海奇缘",
			"premise":     "导入简介",
		})
		r, err := http.Post(ts.URL+"/api/novels/import/"+jobID+"/commit", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		if r.StatusCode != http.StatusOK {
			errBody, _ := io.ReadAll(r.Body)
			t.Fatalf("commit failed status=%d body=%s", r.StatusCode, errBody)
		}
		var out store.ImportBatchResult
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	firstCommit := commitReq(uploaded.ID)
	if firstCommit.Idempotent || firstCommit.ImportedCount != 11 {
		t.Fatalf("expected 11 imported chapters, got %+v", firstCommit)
	}
	novelID := firstCommit.Novel.ID

	// Verify disk layout: 11 private md files, 0 memory md files.
	privFiles, _ := filepath.Glob(filepath.Join(st.Dir(), "novels", novelID, "private", "chapters", "*.md"))
	memFiles, _ := filepath.Glob(filepath.Join(st.Dir(), "novels", novelID, "memory", "chapters", "*.md"))
	if len(privFiles) != 11 || len(memFiles) != 0 {
		t.Fatalf("unexpected disk layout: priv=%d mem=%d", len(privFiles), len(memFiles))
	}

	// 6. Repeat commit on same job must be idempotent.
	repeatCommit := commitReq(uploaded.ID)
	if !repeatCommit.Idempotent || repeatCommit.Novel.ID != novelID {
		t.Fatalf("expected idempotent repeat commit, got %+v", repeatCommit)
	}

	// 7. Re-uploading identical file as a new job and committing must hit store-level idempotency key.
	body2, ct2 := buildMultipartUpload(t, "file", "星海奇缘.txt", raw, map[string]string{
		"split_strategy": "zh_standard",
	})
	resp2, err := http.Post(ts.URL+"/api/novels/import/upload", ct2, body2)
	if err != nil {
		t.Fatal(err)
	}
	var uploaded2 model.ImportJob
	_ = json.NewDecoder(resp2.Body).Decode(&uploaded2)
	resp2.Body.Close()

	crossJobCommit := commitReq(uploaded2.ID)
	if !crossJobCommit.Idempotent || crossJobCommit.Novel.ID != novelID {
		t.Fatalf("expected store-level idempotent hit across jobs, got %+v", crossJobCommit)
	}

	// 8. Verify GET /api/novels/{id}?bodies=none + on-demand GET /api/novels/{id}/chapters/{chId}.
	metaResp, err := http.Get(ts.URL + "/api/novels/" + novelID + "?bodies=none")
	if err != nil {
		t.Fatal(err)
	}
	defer metaResp.Body.Close()
	var novelMeta model.NovelDetail
	if err := json.NewDecoder(metaResp.Body).Decode(&novelMeta); err != nil {
		t.Fatal(err)
	}
	if len(novelMeta.Chapters) != 11 {
		t.Fatalf("expected 11 chapter metas, got %d", len(novelMeta.Chapters))
	}
	if novelMeta.Chapters[0].ContentMD != "" {
		t.Fatalf("expected empty content_md when bodies=none")
	}
	if novelMeta.Chapters[0].Title != "重命名首章" || novelMeta.Chapters[0].Volume != "第一卷 修订卷" {
		t.Fatalf("unexpected chapter 0 meta: %+v", novelMeta.Chapters[0])
	}

	chResp, err := http.Get(fmt.Sprintf("%s/api/novels/%s/chapters/%s", ts.URL, novelID, novelMeta.Chapters[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	defer chResp.Body.Close()
	var singleCh model.NovelChapter
	if err := json.NewDecoder(chResp.Body).Decode(&singleCh); err != nil {
		t.Fatal(err)
	}
	if singleCh.ContentMD == "" || singleCh.Volume != "第一卷 修订卷" {
		t.Fatalf("expected full body & volume on demand, got %+v", singleCh)
	}
}

// IMP-GATE-03 via HTTP: append_existing 50 chapters -> single Revision + single undo-*.json -> rollback.
func TestImportHTTP_AppendExistingAndSingleStepUndo(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &fakeLLM{})
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Seed existing novel with 2 chapters.
	p, err := st.SaveNovel(model.NovelProject{Title: "长篇连载"})
	if err != nil {
		t.Fatal(err)
	}
	p, _, err = st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "第一章 序幕", ContentMD: "原始第一章"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "第二章 旅途", ContentMD: "原始第二章"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	prevRev := p.Revision

	// Upload 50 chapters and commit in append_existing mode.
	raw := []byte(makeSampleChaptersText(50, false))
	body, ct := buildMultipartUpload(t, "file", "续写五十章.txt", raw, map[string]string{
		"split_strategy":  "zh_standard",
		"target_mode":     "append_existing",
		"target_novel_id": p.ID,
	})
	resp, err := http.Post(ts.URL+"/api/novels/import/upload", ct, body)
	if err != nil {
		t.Fatal(err)
	}
	var job model.ImportJob
	_ = json.NewDecoder(resp.Body).Decode(&job)
	resp.Body.Close()
	if job.TotalChapters != 50 {
		t.Fatalf("expected 50 staged chapters, got %d", job.TotalChapters)
	}

	commitBody, _ := json.Marshal(map[string]any{
		"target_mode":     "append_existing",
		"target_novel_id": p.ID,
	})
	cResp, err := http.Post(ts.URL+"/api/novels/import/"+job.ID+"/commit", "application/json", bytes.NewReader(commitBody))
	if err != nil {
		t.Fatal(err)
	}
	defer cResp.Body.Close()
	if cResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(cResp.Body)
		t.Fatalf("append commit status=%d body=%s", cResp.StatusCode, b)
	}
	var res store.ImportBatchResult
	if err := json.NewDecoder(cResp.Body).Decode(&res); err != nil {
		t.Fatal(err)
	}
	if res.ImportedCount != 50 || res.Novel.Revision != prevRev+1 {
		t.Fatalf("unexpected append commit result: %+v", res)
	}

	// Verify history endpoint exposes prevRev as single undo step.
	hResp, err := http.Get(ts.URL + "/api/novels/" + p.ID + "/history")
	if err != nil {
		t.Fatal(err)
	}
	defer hResp.Body.Close()
	var revs []int64
	if err := json.NewDecoder(hResp.Body).Decode(&revs); err != nil {
		t.Fatal(err)
	}
	if len(revs) == 0 || revs[0] != prevRev {
		t.Fatalf("expected top history revision %d, got %v", prevRev, revs)
	}

	// Execute single-step undo and verify all 50 chapters are removed cleanly.
	detail, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := st.RestorePlan(detail, prevRev)
	if err != nil {
		t.Fatalf("RestorePlan: %v", err)
	}
	if _, _, err := st.Commit(plan.Project, plan.Chapters, plan.Added); err != nil {
		t.Fatalf("undo Commit: %v", err)
	}
	after, err := st.GetNovelMeta(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(after.Chapters) != 2 {
		t.Fatalf("expected 2 chapters after single-step undo, got %d", len(after.Chapters))
	}
}

func TestImportHTTP_PasteReparseEventsDeleteAndSizeLimit(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &fakeLLM{})
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Paste upload.
	pastePayload, _ := json.Marshal(map[string]any{
		"title":          "粘贴小说",
		"text":           "# 第一章 起点\n\n这是粘贴的第一章正文。\n\n# 第二章 终章\n\n这是粘贴的第二章正文。",
		"split_strategy": "markdown",
	})
	resp, err := http.Post(ts.URL+"/api/novels/import/upload", "application/json", bytes.NewReader(pastePayload))
	if err != nil {
		t.Fatal(err)
	}
	var job model.ImportJob
	if err := json.NewDecoder(resp.Body).Decode(&job); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || job.TotalChapters != 2 {
		t.Fatalf("unexpected paste upload: status=%d total=%d", resp.StatusCode, job.TotalChapters)
	}

	// 2. Reparse with length strategy.
	reparseBody, _ := json.Marshal(map[string]any{
		"split_strategy":  "length",
		"max_chunk_words": 5000,
	})
	rResp, err := http.Post(ts.URL+"/api/novels/import/"+job.ID+"/reparse", "application/json", bytes.NewReader(reparseBody))
	if err != nil {
		t.Fatal(err)
	}
	var reparsed model.ImportJob
	_ = json.NewDecoder(rResp.Body).Decode(&reparsed)
	rResp.Body.Close()
	if rResp.StatusCode != http.StatusOK || reparsed.TotalChapters != 1 {
		t.Fatalf("unexpected reparse result: status=%d total=%d", rResp.StatusCode, reparsed.TotalChapters)
	}

	// 3. SSE events endpoint.
	eResp, err := http.Get(ts.URL + "/api/novels/import/" + job.ID + "/events")
	if err != nil {
		t.Fatal(err)
	}
	sseBytes, _ := io.ReadAll(eResp.Body)
	eResp.Body.Close()
	if eResp.StatusCode != http.StatusOK || !strings.Contains(string(sseBytes), "event: done") {
		t.Fatalf("unexpected SSE response: status=%d body=%s", eResp.StatusCode, sseBytes)
	}

	// 4. Delete staging job.
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/novels/import/"+job.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on delete, got %d", delResp.StatusCode)
	}
	getAfterDel, err := http.Get(ts.URL + "/api/novels/import/" + job.ID)
	if err != nil {
		t.Fatal(err)
	}
	getAfterDel.Body.Close()
	if getAfterDel.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", getAfterDel.StatusCode)
	}

	// 5. Oversized paste returns 413.
	tooLargePaste, _ := json.Marshal(map[string]any{
		"title": "超大粘贴",
		"text":  strings.Repeat("a", int(importer.MaxPasteBytes)+1024),
	})
	bigResp, err := http.Post(ts.URL+"/api/novels/import/upload", "application/json", bytes.NewReader(tooLargePaste))
	if err != nil {
		t.Fatal(err)
	}
	bigResp.Body.Close()
	if bigResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized paste, got %d", bigResp.StatusCode)
	}
}
