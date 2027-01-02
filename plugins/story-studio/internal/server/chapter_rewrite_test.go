package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type sseEvent struct {
	Name string
	Data string
}

func parseSSEStream(raw string) []sseEvent {
	var events []sseEvent
	blocks := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n\n")
	for _, blk := range blocks {
		blk = strings.TrimSpace(blk)
		if blk == "" {
			continue
		}
		var ev sseEvent
		for _, line := range strings.Split(blk, "\n") {
			if strings.HasPrefix(line, "event:") {
				ev.Name = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				if ev.Data != "" {
					ev.Data += "\n"
				}
				ev.Data += strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			}
		}
		if ev.Name != "" || ev.Data != "" {
			events = append(events, ev)
		}
	}
	return events
}

type failingStreamLLM struct {
	chunks []string
	err    error
}

func (f *failingStreamLLM) StreamChat(_ context.Context, _ llm.RequestOptions, onDelta func(string) error) (string, error) {
	for _, c := range f.chunks {
		if onDelta != nil {
			_ = onDelta(c)
		}
	}
	return "", f.err
}

func TestServerChapterRewriteSSEAndApplyUndo_REWGATE01(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := st.GetSettings()
	if err != nil {
		t.Fatal(err)
	}
	cfg.RAG = model.DefaultRAGConfig()
	cfg.RAG.Enabled = true
	if _, err := st.SaveSettings(cfg); err != nil {
		t.Fatal(err)
	}

	p, err := st.SaveNovel(model.NovelProject{
		Title:       "长夜行",
		StyleGuide:  "冷峻克制",
		OutlineMD:   "三章悬疑总纲",
		RAGBindings: []model.RAGBinding{{KBID: "kb1", KBName: "设定集", Role: "lore"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	ch1Body := "第1章正文末尾：CH1_END_暴雨敲打阁楼天窗。"
	ch2Orig := "第2章原始正文：CH2_BODY_主角在抽屉夹层发现密信与钥匙。"
	ch3Body := "第3章正文开头：CH3_START_次日清晨码头雾气未散。"
	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "第一章", ContentMD: ch1Body, Summary: "夜雨抵达阁楼"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "第二章", BeatSheet: "发现密信", ContentMD: ch2Orig, Summary: "旧摘要"},
		{ProjectID: p.ID, ChapterNo: 3, Title: "第三章", ContentMD: ch3Body},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ch2 := chs[1]

	var ragMu sync.Mutex
	var excludedSeen []string
	ragSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var env struct {
			ActionOrPath string `json:"actionOrPath"`
			Payload      string `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&env)
		var sr rag.SearchRequest
		_ = json.Unmarshal([]byte(env.Payload), &sr)
		ragMu.Lock()
		excludedSeen = append(excludedSeen, sr.ExcludeSourceKeys...)
		ragMu.Unlock()
		out, _ := json.Marshal(rag.SearchResponse{
			OK:     true,
			Engine: "hybrid",
			Hits: []rag.Hit{
				{ID: "h1", KBID: "kb1", Title: "码头档案", SourceKey: "lore/dock.md", Content: "码头三号仓曾遭纵火。", Score: 0.9},
			},
		})
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "statusCode": 200, "output": string(out)})
	}))
	defer ragSrv.Close()

	fake := &fakeLLM{chunks: []string{"重写后的第2章：", "密信与钥匙尽在掌握。"}}
	svc := service.New(st, fake)
	svc.RAG = rag.NewClient(ragSrv.URL, "sec", "story-studio")
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. SSE Preview for chapter_rewrite
	bodyBytes, _ := json.Marshal(map[string]any{
		"kind":                 "chapter_rewrite",
		"chapter":              ch2.ID,
		"revision":             p.Revision,
		"presets":              []string{"polish_prose", "pacing_tighten"},
		"preserve_constraints": "保留抽屉夹层密信与钥匙",
		"use_next_anchor":      true,
		"target_words":         2500,
		"instruction":          "强化悬疑节奏",
	})
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/novels/"+p.ID+"/preview", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	rawSSE, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("expected 200 SSE, got %d: %s", res.StatusCode, string(rawSSE))
	}

	events := parseSSEStream(string(rawSSE))
	var sawRAGMeta, sawDone bool
	var deltaBuf strings.Builder
	var donePayload struct {
		Token    string           `json:"token"`
		Proposal service.Proposal `json:"proposal"`
	}
	for _, ev := range events {
		switch ev.Name {
		case "rag_meta":
			sawRAGMeta = true
		case "delta":
			var d struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal([]byte(ev.Data), &d)
			deltaBuf.WriteString(d.Text)
		case "done":
			sawDone = true
			if err := json.Unmarshal([]byte(ev.Data), &donePayload); err != nil {
				t.Fatalf("decode done event: %v", err)
			}
		}
	}
	if !sawRAGMeta || !sawDone || donePayload.Token == "" {
		t.Fatalf("expected rag_meta + done + review token, got ragMeta=%v done=%v token=%q raw=%s", sawRAGMeta, sawDone, donePayload.Token, string(rawSSE))
	}
	if deltaBuf.String() != "重写后的第2章：密信与钥匙尽在掌握。" {
		t.Fatalf("unexpected SSE delta output: %q", deltaBuf.String())
	}

	// Verify RAG excluded current chapter and LLM received all anchors + original body.
	wantExclude := "chapters/" + ch2.ID + ".md"
	ragMu.Lock()
	hasExclude := slices.Contains(excludedSeen, wantExclude)
	ragMu.Unlock()
	if !hasExclude {
		t.Fatalf("expected RAG exclude %q, got %v", wantExclude, excludedSeen)
	}
	if len(fake.lastMsgs) != 2 {
		t.Fatalf("expected 2 LLM messages, got %d", len(fake.lastMsgs))
	}
	for _, want := range []string{"CH2_BODY_", "CH1_END_", "CH3_START_", "保留抽屉夹层密信与钥匙", "码头三号仓曾遭纵火"} {
		if !strings.Contains(fake.lastMsgs[1].Content, want) {
			t.Errorf("LLM user message missing %q", want)
		}
	}

	// 2. Apply review token via POST /api/novels/{id}/apply
	applyBody, _ := json.Marshal(map[string]string{"token": donePayload.Token})
	applyRes, err := http.Post(ts.URL+"/api/novels/"+p.ID+"/apply", "application/json", bytes.NewReader(applyBody))
	if err != nil {
		t.Fatal(err)
	}
	var applied model.NovelDetail
	_ = json.NewDecoder(applyRes.Body).Decode(&applied)
	applyRes.Body.Close()
	if applyRes.StatusCode != 200 {
		t.Fatalf("apply failed with status %d", applyRes.StatusCode)
	}
	if len(applied.Chapters) != 1 || applied.Chapters[0].ID != ch2.ID || applied.Chapters[0].ContentMD != "重写后的第2章：密信与钥匙尽在掌握。" || !applied.Chapters[0].SummaryStale {
		t.Fatalf("expected committed rewrite with SummaryStale=true, got %+v", applied.Chapters)
	}
	persisted, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if persisted.Chapters[1].ContentMD != "重写后的第2章：密信与钥匙尽在掌握。" || !persisted.Chapters[1].SummaryStale {
		t.Fatalf("expected persisted ch2 rewrite with SummaryStale=true, got %+v", persisted.Chapters[1])
	}

	// 3. One-click undo via preview(undo) + apply
	undoReqBytes, _ := json.Marshal(map[string]any{"kind": "undo", "revision": applied.Project.Revision})
	undoRes, err := http.Post(ts.URL+"/api/novels/"+p.ID+"/preview", "application/json", bytes.NewReader(undoReqBytes))
	if err != nil {
		t.Fatal(err)
	}
	var undoPreview struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(undoRes.Body).Decode(&undoPreview)
	undoRes.Body.Close()
	if undoRes.StatusCode != 200 || undoPreview.Token == "" {
		t.Fatalf("undo preview failed: status=%d token=%q", undoRes.StatusCode, undoPreview.Token)
	}
	undoApplyBytes, _ := json.Marshal(map[string]string{"token": undoPreview.Token})
	undoApplyRes, err := http.Post(ts.URL+"/api/novels/"+p.ID+"/apply", "application/json", bytes.NewReader(undoApplyBytes))
	if err != nil {
		t.Fatal(err)
	}
	var restored model.NovelDetail
	_ = json.NewDecoder(undoApplyRes.Body).Decode(&restored)
	undoApplyRes.Body.Close()
	if undoApplyRes.StatusCode != 200 || len(restored.Chapters) != 1 || restored.Chapters[0].ContentMD != ch2Orig {
		t.Fatalf("undo apply did not restore original ch2 body: status=%d chapters=%+v", undoApplyRes.StatusCode, restored.Chapters)
	}
	afterUndo, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterUndo.Chapters[1].ContentMD != ch2Orig {
		t.Fatalf("persisted ch2 body after undo mismatch: %q", afterUndo.Chapters[1].ContentMD)
	}
}

func TestServerChapterRewriteStreamTruncationDoesNotPersist(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "断流测试"})
	if err != nil {
		t.Fatal(err)
	}
	orig := "原始完整章节内容。"
	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "第一章", ContentMD: orig},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &failingStreamLLM{chunks: []string{"残缺片段"}, err: errors.New("output truncated: finish_reason=length")})
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	bodyBytes, _ := json.Marshal(map[string]any{
		"kind":     "chapter_rewrite",
		"chapter":  chs[0].ID,
		"revision": p.Revision,
	})
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/novels/"+p.ID+"/preview", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	rawSSE, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if !strings.Contains(string(rawSSE), "event: error") {
		t.Fatalf("expected SSE error event on truncated stream, got: %s", string(rawSSE))
	}
	d, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if d.Chapters[0].ContentMD != orig {
		t.Fatalf("truncated rewrite mutated stored chapter: %q", d.Chapters[0].ContentMD)
	}
}
