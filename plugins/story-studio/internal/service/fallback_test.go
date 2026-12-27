package service

import (
	"context"
	"strings"
	"testing"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

type stubLLM struct {
	calls   []llm.RequestOptions
	handler func(opts llm.RequestOptions) (string, error)
}

func (s *stubLLM) StreamChat(_ context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	s.calls = append(s.calls, opts)
	reply, err := s.handler(opts)
	if err == nil && onDelta != nil && reply != "" {
		_ = onDelta(reply)
	}
	return reply, err
}

func TestValidateBaseURL_LocalInferenceWhitelist(t *testing.T) {
	allowed := []string{
		"http://127.0.0.1:18096/v1",
		"http://127.0.0.1:11434/v1",
		"http://localhost:5001/v1",
		"http://127.0.0.1:8000/v1",
		"http://127.0.0.1:8080/v1",
		"https://openrouter.ai/api/v1",
	}
	for _, u := range allowed {
		if _, err := llm.ValidateBaseURL(u, false); err != nil {
			t.Fatalf("expected %s to be allowed, got error: %v", u, err)
		}
	}
	blocked := []string{
		"http://127.0.0.1:9999/v1",
		"http://192.0.2.5:11434/v1",
		"https://192.168.1.10/v1",
	}
	for _, u := range blocked {
		if _, err := llm.ValidateBaseURL(u, false); err == nil {
			t.Fatalf("expected %s to be blocked", u)
		}
	}
}

func TestIsSoftRefusal(t *testing.T) {
	if !llm.IsSoftRefusal("抱歉，我无法生成此类内容。") {
		t.Fatal("expected Chinese soft refusal to match")
	}
	if !llm.IsSoftRefusal("I'm sorry, but I can't assist with that request.") {
		t.Fatal("expected English soft refusal to match")
	}
	if llm.IsSoftRefusal("她轻轻叹了口气，把窗帘拉上，屋子里顿时安静下来。") {
		t.Fatal("normal roleplay prose should not be flagged as refusal")
	}
}

func TestSoftRefusalCrossProviderFallback(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SaveAPIKey("primary-key"); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveFallbackAPIKey("fallback-key"); err != nil {
		t.Fatal(err)
	}
	stub := &stubLLM{
		handler: func(opts llm.RequestOptions) (string, error) {
			if opts.BaseURL == "http://127.0.0.1:18096/v1" {
				return "抱歉，我无法满足这个请求。", nil
			}
			return "窗外雨声淅沥，她把热茶推到你手边。", nil
		},
	}
	svc := New(st, stub)
	cfg := model.DefaultSettings()
	cfg.FallbackBaseURL = "http://127.0.0.1:11434/v1"
	cfg.FallbackModel = "local-rp-8b"
	cfg.DetectSoftRefusal = true
	if _, err := svc.UpdateSettings(cfg); err != nil {
		t.Fatal(err)
	}
	ch, err := st.SaveCharacter(model.CharacterCard{Name: "林夕"})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := svc.CreateRPSession(model.RPSession{CharacterIDs: []string{ch.ID}})
	if err != nil {
		t.Fatal(err)
	}

	var streamed strings.Builder
	turn, err := svc.SendRPMessage(context.Background(), sess.Session.ID, "继续刚才的剧情", "", "medium", "", "", "", func(chunk string) error {
		streamed.WriteString(chunk)
		return nil
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(stub.calls) != 2 {
		t.Fatalf("expected 2 calls (primary + fallback), got %d", len(stub.calls))
	}
	if stub.calls[1].BaseURL != "http://127.0.0.1:11434/v1" || stub.calls[1].Model != "local-rp-8b" || stub.calls[1].APIKey != "fallback-key" {
		t.Fatalf("unexpected fallback opts: %+v", stub.calls[1])
	}
	if !strings.Contains(turn.ActiveContent(), "热茶") || strings.Contains(streamed.String(), "抱歉") {
		t.Fatalf("expected clean fallback output, got content=%q streamed=%q", turn.ActiveContent(), streamed.String())
	}
}

func TestAssembleRoleplaySkipsRefusedTurns(t *testing.T) {
	turns := []model.RPTurn{
		{Role: "user", Candidates: []model.RPCandidate{{Content: "你好", Status: "done"}}},
		{Role: "assistant", Candidates: []model.RPCandidate{{Content: "抱歉，我无法生成此类内容。", Status: "refused"}}},
		{Role: "user", Candidates: []model.RPCandidate{{Content: "换个话题吧", Status: "done"}}},
	}
	msgs := storyctx.AssembleRoleplay(model.RPSession{}, nil, nil, nil, turns, 8192, 1024, "medium", "", "", "")
	for _, m := range msgs {
		if strings.Contains(m.Content, "抱歉，我无法生成此类内容") {
			t.Fatalf("refused turn should have been scrubbed from context: %+v", msgs)
		}
	}
}

func TestBranchRPSession(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := New(st, &stubLLM{
		handler: func(opts llm.RequestOptions) (string, error) {
			return "新的剧情展开。", nil
		},
	})
	ch, err := st.SaveCharacter(model.CharacterCard{Name: "苏晴", FirstMes: "开场白"})
	if err != nil {
		t.Fatal(err)
	}
	orig, err := svc.CreateRPSession(model.RPSession{Title: "主线故事", CharacterIDs: []string{ch.ID}})
	if err != nil {
		t.Fatal(err)
	}
	// Append two more turns so orig has 3 turns total.
	if _, err := svc.SendRPMessage(context.Background(), orig.Session.ID, "第一句", "", "medium", "", "", "", nil); err != nil {
		t.Fatal(err)
	}
	orig, err = st.GetRPSession(orig.Session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(orig.Turns) != 3 {
		t.Fatalf("expected 3 turns, got %d", len(orig.Turns))
	}

	// Branch from turn index 1 (second turn).
	cutTurnID := orig.Turns[1].ID
	branched, err := svc.BranchRPSession(orig.Session.ID, cutTurnID, "平行线A")
	if err != nil {
		t.Fatalf("branch failed: %v", err)
	}
	if branched.Session.ID == orig.Session.ID {
		t.Fatal("branched session must have a new ID")
	}
	if branched.Session.Title != "平行线A" {
		t.Fatalf("unexpected title: %q", branched.Session.Title)
	}
	if branched.Session.ParentSessionID != orig.Session.ID || branched.Session.BranchedFromTurnID != cutTurnID {
		t.Fatalf("unexpected parent metadata: %+v", branched.Session)
	}
	if len(branched.Turns) != 2 {
		t.Fatalf("expected 2 turns in branch, got %d", len(branched.Turns))
	}
}

func TestAssembleRoleplaySingleSystemAndCleanPrompt(t *testing.T) {
	sess := model.RPSession{AuthorNote: "保持轻松日常氛围"}
	turns := []model.RPTurn{
		{Role: "system", Candidates: []model.RPCandidate{{Content: "次日清晨", Status: "done"}}},
		{Role: "user", Candidates: []model.RPCandidate{{Content: "早安", Status: "done"}}},
	}
	msgs := storyctx.AssembleRoleplay(sess, nil, nil, nil, turns, 8192, 1024, "long", "romance", "", "自然收尾")
	if len(msgs) < 2 || msgs[0].Role != "system" {
		t.Fatalf("expected leading system message, got %+v", msgs)
	}
	for i := 1; i < len(msgs); i++ {
		if msgs[i].Role == "system" {
			t.Fatalf("unexpected non-leading system message at index %d: %+v", i, msgs[i])
		}
	}
	if strings.Contains(msgs[0].Content, "严禁跳出角色") || strings.Contains(msgs[0].Content, "均为虚构艺术表达") {
		t.Fatalf("system prompt should not contain jailbreak-like preamble: %s", msgs[0].Content)
	}
	if !strings.Contains(msgs[0].Content, "保持轻松日常氛围") || !strings.Contains(msgs[0].Content, "自然收尾") {
		t.Fatalf("expected author note and PHI to be folded into leading system prompt")
	}
}

func TestAssembleRoleplayStatusPanelHint(t *testing.T) {
	sess := model.RPSession{ShowStatusPanel: true}
	turns := []model.RPTurn{
		{Role: "user", Candidates: []model.RPCandidate{{Content: "你好", Status: "done"}}},
	}
	msgs := storyctx.AssembleRoleplay(sess, nil, nil, nil, turns, 8192, 1024, "long", "charm", "", "")
	last := msgs[len(msgs)-1]
	if last.Role != "user" || !strings.Contains(last.Content, "<status>") {
		t.Fatalf("expected trailing user message to contain <status> hint, got: %+v", last)
	}
}

func TestCompactRPContextFallbackAndSlicing(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Simulate upstream soft refusal during summarization to verify safe degradation.
	svc := New(st, &stubLLM{
		handler: func(opts llm.RequestOptions) (string, error) {
			return "抱歉，我无法回答这个问题。", nil
		},
	})
	ch, err := st.SaveCharacter(model.CharacterCard{Name: "测试角色", FirstMes: "第1轮开场"})
	if err != nil {
		t.Fatal(err)
	}
	orig, err := svc.CreateRPSession(model.RPSession{Title: "归档测试", CharacterIDs: []string{ch.ID}})
	if err != nil {
		t.Fatal(err)
	}
	turns := orig.Turns
	for i := 2; i <= 8; i++ {
		turns = append(turns, model.RPTurn{
			ID:         store.NewID("turn"),
			Role:       "user",
			Candidates: []model.RPCandidate{{Content: "历史消息" + string(rune('0'+i)), Status: "done"}},
		})
	}
	if _, err := st.SaveRPSession(orig.Session, turns); err != nil {
		t.Fatal(err)
	}
	compacted, err := svc.CompactRPContext(context.Background(), orig.Session.ID, 3, "")
	if err != nil {
		t.Fatalf("CompactRPContext should degrade safely on refusal, got err: %v", err)
	}
	if compacted.SummaryUptoTurn != 5 {
		t.Fatalf("expected SummaryUptoTurn=5 (8-3), got %d", compacted.SummaryUptoTurn)
	}
	msgs := storyctx.AssembleRoleplay(compacted, nil, nil, nil, turns, 8192, 1024, "long", "", "", "")
	if len(msgs) != 4 { // 1 system + 3 recent turns
		t.Fatalf("expected 1 system + 3 recent turns = 4 msgs, got %d", len(msgs))
	}
}
