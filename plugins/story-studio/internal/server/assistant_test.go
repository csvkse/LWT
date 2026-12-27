package server_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type mockAssistantLLM struct {
	lastPrompt string
	reply      string
}

func (m *mockAssistantLLM) StreamChat(_ context.Context, opts llm.RequestOptions, _ func(string) error) (string, error) {
	if len(opts.Messages) > 0 {
		m.lastPrompt = opts.Messages[len(opts.Messages)-1].Content
	}
	return m.reply, nil
}

func TestUnifiedAssistantPriorRecapMultiEntityAndConflict(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mock := &mockAssistantLLM{}
	h := server.New(service.New(st, mock), server.Options{}).Handler()

	// Setup novel with 3 chapters (ch1 & ch2 have prior plot, ch3 is empty) + 1 shared character
	c, _ := st.SaveCharacter(model.CharacterCard{Name: "顾欣怡", Description: "职场精英", Personality: "冷静"})
	p, _ := st.SaveNovel(model.NovelProject{Title: "都市丽人"})
	_, _ = st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 1, Title: "第1章", Summary: "顾欣怡在咖啡馆偶遇叶萱。"})
	_, _ = st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 2, Title: "第2章", ContentMD: "两人合作拿下重要项目，关系升温。"})
	ch3, _ := st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 3, Title: "第3章", ContentMD: ""})

	// Create persistent assistant session
	sBytes := doJSON(t, h, "POST", "/api/assistant/sessions", `{"title":"都市丽人讨论","context":{"novel_id":"`+p.ID+`","chapter_id":"`+ch3.ID+`","character_ids":["`+c.ID+`"]}}`, 200)
	var sess store.AssistantSession
	_ = json.Unmarshal(sBytes, &sess)

	// UAA-01 & UAA-02: Send message focusing empty ch3 -> must auto-inject ch1 & ch2 recap + produce 2-entity ChangeSet
	mock.reply = `{"answer":"已结合前两章前情拟定第3章细纲并优化顾欣怡性格。","edits":[` +
		`{"target_kind":"novel_chapter","target_id":"` + ch3.ID + `","field":"beat_sheet","value":"承接项目庆功宴，两人坦诚心意。"},` +
		`{"target_kind":"character_card","target_id":"` + c.ID + `","field":"personality","value":"外冷内热、果断细腻"}` +
		`]}`
	mBytes := doJSON(t, h, "POST", "/api/assistant/sessions/"+sess.ID+"/messages",
		`{"message":"承接前两章写第3章细纲，并补充顾欣怡性格","context":{"novel_id":"`+p.ID+`","chapter_id":"`+ch3.ID+`","character_ids":["`+c.ID+`"]}}`, 200)

	if !strings.Contains(mock.lastPrompt, "咖啡馆偶遇叶萱") || !strings.Contains(mock.lastPrompt, "合作拿下重要项目") {
		t.Fatalf("expected prior chapters 1 & 2 recap in prompt, got: %s", mock.lastPrompt)
	}

	var mResp struct {
		Session store.AssistantSession `json:"session"`
		Reply   store.AssistantMessage `json:"reply"`
	}
	_ = json.Unmarshal(mBytes, &mResp)
	if len(mResp.Reply.Changes) != 2 || mResp.Reply.Token == "" {
		t.Fatalf("expected 2 changes with token, got: %+v", mResp.Reply)
	}

	// UAA-03: Apply ONLY the first change (ch3 beat_sheet), leaving character untouched
	firstID := mResp.Reply.Changes[0].ID
	secondID := mResp.Reply.Changes[1].ID
	doJSON(t, h, "POST", "/api/assistant/sessions/"+sess.ID+"/apply",
		`{"token":"`+mResp.Reply.Token+`","selected_ids":["`+firstID+`"]}`, 200)

	afterNovel, _ := st.GetNovel(p.ID)
	if afterNovel.Chapters[2].BeatSheet != "承接项目庆功宴，两人坦诚心意。" {
		t.Fatalf("ch3 beat_sheet not updated: %+v", afterNovel.Chapters[2])
	}
	afterChar, _ := st.GetCharacter(c.ID)
	if afterChar.Personality != "冷静" {
		t.Fatalf("unselected character should remain unchanged, got %q", afterChar.Personality)
	}

	// UAA-04: Externally edit character -> applying second change must return 409
	afterChar.Description = "外部已改"
	_, _ = st.SaveCharacter(afterChar)
	doJSON(t, h, "POST", "/api/assistant/sessions/"+sess.ID+"/apply",
		`{"token":"`+mResp.Reply.Token+`","selected_ids":["`+secondID+`"]}`, 409)

	// UAA-05: Reload persisted session
	reloadedBytes := doJSON(t, h, "GET", "/api/assistant/sessions/"+sess.ID, "", 200)
	var reloaded store.AssistantSession
	_ = json.Unmarshal(reloadedBytes, &reloaded)
	if len(reloaded.Messages) != 2 {
		t.Fatalf("expected 2 persisted messages, got %d", len(reloaded.Messages))
	}
}
