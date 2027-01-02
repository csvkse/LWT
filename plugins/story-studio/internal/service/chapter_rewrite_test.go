package service_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type recordingLLM struct {
	mu       sync.Mutex
	outputs  []string
	calls    int
	captured [][]llm.Message
}

func (r *recordingLLM) StreamChat(_ context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	r.mu.Lock()
	idx := r.calls
	r.calls++
	msgs := make([]llm.Message, len(opts.Messages))
	copy(msgs, opts.Messages)
	r.captured = append(r.captured, msgs)
	out := "重写后正文"
	if idx < len(r.outputs) {
		out = r.outputs[idx]
	} else if len(r.outputs) > 0 {
		out = r.outputs[len(r.outputs)-1]
	}
	r.mu.Unlock()
	if onDelta != nil {
		mid := len(out) / 2
		// Split on rune boundary to avoid corrupting UTF-8 in delta chunks.
		runes := []rune(out)
		mid = len(runes) / 2
		if mid > 0 {
			if err := onDelta(string(runes[:mid])); err != nil {
				return "", err
			}
			if err := onDelta(string(runes[mid:])); err != nil {
				return "", err
			}
		} else if err := onDelta(out); err != nil {
			return "", err
		}
	}
	return out, nil
}

func TestChapterRewrite_REWGATE01_ContextAnchorsRAGExcludeAndReviewFlow(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Enable RAG in settings.
	cfg, err := st.GetSettings()
	if err != nil {
		t.Fatal(err)
	}
	cfg.RAG = model.DefaultRAGConfig()
	cfg.RAG.Enabled = true
	if _, err := st.SaveSettings(cfg); err != nil {
		t.Fatal(err)
	}

	world, err := st.SaveWorld(model.WorldBible{
		Name:        "旧雾港",
		Genre:       "悬疑",
		GlobalRules: "大潮之夜无线电失灵。",
		Lorebook: []model.LorebookEntry{
			{ID: "lb1", Name: "密信火漆", Keys: []string{"火漆"}, Content: "红黑双色火漆属于港务暗线。", Priority: 10, Enabled: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	char, err := st.SaveCharacter(model.CharacterCard{
		Name:        "林霜",
		Description: "档案员",
		Personality: "冷静敏锐",
	})
	if err != nil {
		t.Fatal(err)
	}

	p, err := st.SaveNovel(model.NovelProject{
		Title:        "雾港手记",
		StyleGuide:   "克制写实，拒绝模板腔。",
		Bible:        "密信指向灯塔地下室。",
		OutlineMD:    "三章试写总纲。",
		WorldID:      world.ID,
		CharacterIDs: []string{char.ID},
		RAGBindings:  []model.RAGBinding{{KBID: "kb_lore", KBName: "雾港考据", Role: "lore"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	ch1Body := strings.Repeat("海雾弥漫港口。", 120) + "CH1_TAIL_ANCHOR_钟声三响后铁门缓缓开启。"
	ch2Body := strings.Repeat("档案馆内灰尘飞扬，林霜仔细核对旧账本，", 120) + "CH2_ORIGINAL_BODY_火漆密信与末尾窗外黑影。"
	ch3Body := "CH3_HEAD_ANCHOR_黎明警笛骤然划破港口长空。" + strings.Repeat("巡逻艇靠岸。", 100)

	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "夜抵雾港", ContentMD: ch1Body, Summary: "林霜冒雨抵达雾港档案馆。"},
		{ProjectID: p.ID, ChapterNo: 2, Title: "火漆密信", BeatSheet: "发现密信与遭遇监视", ContentMD: ch2Body, Summary: "第二章旧摘要"},
		{ProjectID: p.ID, ChapterNo: 3, Title: "黎明警笛", ContentMD: ch3Body, Summary: "警笛响起引发追查。"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ch2 := chs[1]

	// Mock ReferenceRAG broker endpoint to verify excludeSourceKeys and hit injection.
	var ragMu sync.Mutex
	var capturedSearchReqs []rag.SearchRequest
	ragSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var env struct {
			PluginId     string `json:"pluginId"`
			ActionOrPath string `json:"actionOrPath"`
			Payload      string `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if env.ActionOrPath != "/rag/search" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var req rag.SearchRequest
		if err := json.Unmarshal([]byte(env.Payload), &req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		ragMu.Lock()
		capturedSearchReqs = append(capturedSearchReqs, req)
		ragMu.Unlock()

		// Return both a legitimate lore hit and a simulated self-recall leak to verify both wire exclusion & local filtering.
		out, _ := json.Marshal(rag.SearchResponse{
			OK:     true,
			Engine: "hybrid",
			Hits: []rag.Hit{
				{ID: "h1", KBID: "kb_lore", Title: "旧港档案", SourceKey: "lore/harbor.md", Content: "RAG_LORE_1928年港务密约。", Score: 0.91},
				{ID: "h2", KBID: "kb_lore", Title: "火漆密信", SourceKey: "chapters/" + ch2.ID + ".md", Content: "SELF_RECALL_LEAK_MUST_BE_EXCLUDED", Score: 0.99},
			},
		})
		_ = json.NewEncoder(w).Encode(map[string]any{
			"success":    true,
			"statusCode": 200,
			"output":     string(out),
		})
	}))
	defer ragSrv.Close()

	rewrittenCh2 := "重写后的第2章正文：林霜挑开红黑火漆，取出密信，窗外忽现一道沉默黑影。"
	ai := &recordingLLM{outputs: []string{rewrittenCh2, rewrittenCh2, "第二章重写后新正文。", "自动生成的新摘要：林霜破译密信。"}}
	svc := service.New(st, ai)
	svc.RAG = rag.NewClient(ragSrv.URL, "test-secret", "story-studio")

	var deltas []string
	var ragMetas []service.RAGMeta
	ctx := service.WithRAGMetaCallback(context.Background(), func(m service.RAGMeta) {
		ragMetas = append(ragMetas, m)
	})

	req := service.Request{
		Kind:                "chapter_rewrite",
		Chapter:             ch2.ID,
		Revision:            p.Revision,
		Presets:             []string{model.RewritePresetPolishProse},
		RewriteMode:         model.RewritePresetPacingTighten,
		PreserveConstraints: "必须保留林霜拆开火漆密信与末尾窗外黑影的悬念",
		UseNextAnchor:       true,
		TargetWords:         2600,
		Instruction:         "强化雨夜压迫感",
		OnDelta: func(chunk string) error {
			deltas = append(deltas, chunk)
			return nil
		},
	}

	plan, err := svc.Preview(ctx, p.ID, req)
	if err != nil {
		t.Fatalf("chapter_rewrite Preview failed: %v", err)
	}
	if strings.Join(deltas, "") != rewrittenCh2 {
		t.Fatalf("streamed deltas mismatch: got %q", strings.Join(deltas, ""))
	}

	// Verify RAG request carried ExcludeSourceKeys for current chapter.
	ragMu.Lock()
	if len(capturedSearchReqs) != 1 {
		ragMu.Unlock()
		t.Fatalf("expected 1 RAG search request, got %d", len(capturedSearchReqs))
	}
	wantExclude := "chapters/" + ch2.ID + ".md"
	if !slices.Contains(capturedSearchReqs[0].ExcludeSourceKeys, wantExclude) {
		ragMu.Unlock()
		t.Fatalf("expected ExcludeSourceKeys to contain %q, got %v", wantExclude, capturedSearchReqs[0].ExcludeSourceKeys)
	}
	ragMu.Unlock()

	if len(ragMetas) != 1 || ragMetas[0].Status != "hit" || len(ragMetas[0].Hits) != 1 || ragMetas[0].Hits[0].SourceKey != "lore/harbor.md" {
		t.Fatalf("unexpected RAGMeta (self-recall hit must be excluded): %+v", ragMetas)
	}

	// Verify LLM messages satisfy REW-GATE-01.
	msgs1 := ai.captured[0]
	if len(msgs1) != 2 || msgs1[0].Role != "system" || msgs1[1].Role != "user" {
		t.Fatalf("unexpected message roles: %+v", msgs1)
	}
	user1 := msgs1[1].Content
	for _, want := range []string{
		"CH2_ORIGINAL_BODY_火漆密信与末尾窗外黑影",
		"CH1_TAIL_ANCHOR_钟声三响后铁门缓缓开启",
		"CH3_HEAD_ANCHOR_黎明警笛骤然划破港口长空",
		"必须保留林霜拆开火漆密信与末尾窗外黑影的悬念",
		"polish_prose",
		"pacing_tighten",
		"强化雨夜压迫感",
		"RAG_LORE_1928年港务密约",
		"红黑双色火漆属于港务暗线",
	} {
		if !strings.Contains(user1, want) {
			t.Errorf("LLM user message missing %q", want)
		}
	}
	if strings.Contains(user1, "SELF_RECALL_LEAK_MUST_BE_EXCLUDED") {
		t.Fatalf("current chapter RAG self-recall leaked into LLM prompt")
	}

	// Preview must NOT write to disk before review commit.
	beforeCommit, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if beforeCommit.Chapters[1].ContentMD != ch2Body {
		t.Fatalf("Preview mutated stored chapter before CommitReviewed")
	}
	if len(plan.Chapters) != 1 || !plan.Chapters[0].SummaryStale || plan.Chapters[0].Status != "revised" {
		t.Fatalf("unexpected chapter_rewrite proposal: %+v", plan.Chapters)
	}

	// Second preview with UseNextAnchor=false must omit chapter 3 anchor AND keep system prefix byte-identical.
	reqNoAnchor := req
	reqNoAnchor.UseNextAnchor = false
	reqNoAnchor.OnDelta = nil
	if _, err := svc.Preview(context.Background(), p.ID, reqNoAnchor); err != nil {
		t.Fatalf("chapter_rewrite (UseNextAnchor=false) failed: %v", err)
	}
	msgs2 := ai.captured[1]
	h1 := sha256.Sum256([]byte(msgs1[0].Content))
	h2 := sha256.Sum256([]byte(msgs2[0].Content))
	if hex.EncodeToString(h1[:]) != hex.EncodeToString(h2[:]) {
		t.Fatalf("system prefix was not byte-stable across rewrite previews")
	}
	if strings.Contains(msgs2[1].Content, "CH3_HEAD_ANCHOR") {
		t.Fatalf("next chapter anchor should be omitted when use_next_anchor=false")
	}

	// CommitReviewed persists the rewritten chapter with SummaryStale=true.
	savedProj, savedChs, err := st.CommitReviewed(plan.Project, plan.Chapters, plan.Remove, plan.Sources)
	if err != nil {
		t.Fatalf("CommitReviewed failed: %v", err)
	}
	if len(savedChs) != 1 || savedChs[0].ID != ch2.ID || savedChs[0].ContentMD != rewrittenCh2 || !savedChs[0].SummaryStale {
		t.Fatalf("expected rewritten body and SummaryStale=true after commit, got %+v", savedChs)
	}
	afterCommit, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterCommit.Chapters[1].ContentMD != rewrittenCh2 || !afterCommit.Chapters[1].SummaryStale {
		t.Fatalf("expected persisted rewritten ch2 with SummaryStale=true, got stale=%v body=%q", afterCommit.Chapters[1].SummaryStale, afterCommit.Chapters[1].ContentMD)
	}

	// One-click undo restores original chapter body cleanly.
	undoPlan, err := svc.Preview(context.Background(), p.ID, service.Request{
		Kind:     "undo",
		Revision: savedProj.Revision,
	})
	if err != nil {
		t.Fatalf("undo preview failed: %v", err)
	}
	afterUndoProj, _, err := st.CommitReviewed(undoPlan.Project, undoPlan.Chapters, undoPlan.Remove, undoPlan.Sources)
	if err != nil {
		t.Fatalf("undo commit failed: %v", err)
	}
	afterUndoDetail, err := st.GetNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterUndoDetail.Chapters[1].ContentMD != ch2Body {
		t.Fatalf("undo did not restore original ch2 body")
	}

	// AutoSummary=true clears SummaryStale and populates fresh summary.
	reqAutoSum := req
	reqAutoSum.Revision = afterUndoProj.Revision
	reqAutoSum.AutoSummary = true
	reqAutoSum.OnDelta = nil
	autoPlan, err := svc.Preview(context.Background(), p.ID, reqAutoSum)
	if err != nil {
		t.Fatalf("chapter_rewrite with AutoSummary failed: %v", err)
	}
	if autoPlan.Chapters[0].SummaryStale || autoPlan.Chapters[0].Summary == "" {
		t.Fatalf("expected fresh summary with SummaryStale=false when AutoSummary=true, got stale=%v summary=%q", autoPlan.Chapters[0].SummaryStale, autoPlan.Chapters[0].Summary)
	}
}

func TestChapterRewrite_RejectsEmptyChapter(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "empty-test"})
	if err != nil {
		t.Fatal(err)
	}
	p, chs, err := st.Commit(p, []model.NovelChapter{{ProjectID: p.ID, ChapterNo: 1, Title: "空章", ContentMD: "   "}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &recordingLLM{})
	_, err = svc.Preview(context.Background(), p.ID, service.Request{
		Kind:     "chapter_rewrite",
		Chapter:  chs[0].ID,
		Revision: p.Revision,
	})
	if err == nil || !strings.Contains(err.Error(), "invalid") {
		t.Fatalf("expected invalid error for empty chapter, got: %v", err)
	}
}

func TestSelectionRewritePresetsAndContextWindow(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "选区精修", StyleGuide: "简洁利落"})
	if err != nil {
		t.Fatal(err)
	}
	leftPrefix := "LEFT_FAR_700_" + strings.Repeat("甲", 650)
	selected := "原对白：你好啊。"
	rightSuffix := strings.Repeat("乙", 520) + "_RIGHT_FAR_550"
	body := leftPrefix + selected + rightSuffix

	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, Title: "对峙", BeatSheet: "走廊对峙", ContentMD: body},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ai := &recordingLLM{outputs: []string{"新对白：“别装了，把信交出来。”"}}
	svc := service.New(st, ai)

	start := len([]rune(leftPrefix))
	end := start + len([]rune(selected))
	plan, err := svc.Preview(context.Background(), p.ID, service.Request{
		Kind:                "rewrite",
		Chapter:             chs[0].ID,
		Revision:            p.Revision,
		Start:               start,
		End:                 end,
		Original:            selected,
		Preset:              model.RewritePresetDialogueVivid,
		RewriteMode:         model.RewritePresetPolishProse,
		PreserveConstraints: "保留试探语气",
		TargetWords:         120,
		Instruction:         "加强人物锋芒",
	})
	if err != nil {
		t.Fatalf("selection rewrite failed: %v", err)
	}
	if !strings.Contains(plan.Chapters[0].ContentMD, "别装了，把信交出来") || strings.Contains(plan.Chapters[0].ContentMD, selected) {
		t.Fatalf("selection replacement failed: %q", plan.Chapters[0].ContentMD)
	}
	userPrompt := ai.captured[0][1].Content
	for _, want := range []string{
		"dialogue_vivid",
		"polish_prose",
		"保留试探语气",
		"120",
		"LEFT_FAR_700_",
		"_RIGHT_FAR_550",
	} {
		if !strings.Contains(userPrompt, want) {
			t.Errorf("selection rewrite prompt missing %q", want)
		}
	}
}
