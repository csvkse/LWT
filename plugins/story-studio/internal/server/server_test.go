package server_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type fakeLLM struct {
	chunks   []string
	lastMsgs []llm.Message
}

func (f *fakeLLM) StreamChat(_ context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	f.lastMsgs = opts.Messages
	var sb strings.Builder
	for _, ch := range f.chunks {
		sb.WriteString(ch)
		if onDelta != nil {
			if err := onDelta(ch); err != nil {
				return sb.String(), err
			}
		}
	}
	return sb.String(), nil
}

func TestSSRFAndBaseURLValidation(t *testing.T) {
	if _, err := llm.ValidateBaseURL("http://127.0.0.1:18096/v1", false); err != nil {
		t.Fatalf("expected local ai-gateway to be allowed, got: %v", err)
	}
	if _, err := llm.ValidateBaseURL("http://169.254.169.254/v1", false); err == nil {
		t.Fatalf("expected metadata ip to be blocked")
	}
	if _, err := llm.ValidateBaseURL("http://192.0.2.1:8080/v1", false); err == nil {
		t.Fatalf("expected private http endpoint to be blocked")
	}
	if _, err := llm.ValidateBaseURL("https://api.openai.com/v1", false); err != nil {
		t.Fatalf("expected https endpoint to be allowed, got: %v", err)
	}
}

func TestLorebookMatching(t *testing.T) {
	entries := []model.LorebookEntry{
		{ID: "1", Name: "星辰剑", Keys: []string{"星辰剑", "starblade"}, Content: "传说中的上古神剑。", Priority: 10, Enabled: true},
		{ID: "2", Name: "未启用", Keys: []string{"星辰剑"}, Content: "不应注入", Priority: 20, Enabled: false},
		{ID: "3", Name: "无关词条", Keys: []string{"魔法学院"}, Content: "无关内容", Priority: 5, Enabled: true},
	}
	matched := storyctx.MatchLorebook(entries, "他拔出了星辰剑。", 1024)
	if len(matched) != 1 || matched[0].ID != "1" {
		t.Fatalf("unexpected lorebook matches: %+v", matched)
	}
}

func TestEndToEndRPAndNovelFlow(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	fake := &fakeLLM{chunks: []string{"你好，", "冒险者！"}}
	svc := service.New(st, fake)
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Health check
	res, err := http.Get(ts.URL + "/health")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("health check failed: %v", err)
	}
	res.Body.Close()

	// 2. Import Card V2
	importBody := `{"card":{"spec":"chara_card_v2","spec_version":"2.0","data":{"name":"艾莉娅","description":"银发剑士","personality":"冷静","first_mes":"欢迎来到营地。"}}}`
	res, err = http.Post(ts.URL+"/api/characters/import-v2", "application/json", strings.NewReader(importBody))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("import-v2 failed: %v", err)
	}
	var char model.CharacterCard
	_ = json.NewDecoder(res.Body).Decode(&char)
	res.Body.Close()
	if char.ID == "" || char.Name != "艾莉娅" {
		t.Fatalf("unexpected imported char: %+v", char)
	}

	// 3. Create RP Session & Stream Message + Swipe Regenerate
	sessReq, _ := json.Marshal(map[string]any{"title": "测试会话", "character_ids": []string{char.ID}})
	res, err = http.Post(ts.URL+"/api/rp/sessions", "application/json", bytes.NewReader(sessReq))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("create rp session failed: %v", err)
	}
	var detail model.RPSessionDetail
	_ = json.NewDecoder(res.Body).Decode(&detail)
	res.Body.Close()
	if len(detail.Turns) != 1 {
		t.Fatalf("expected first_mes turn, got %d", len(detail.Turns))
	}

	res, err = http.Post(ts.URL+"/api/rp/sessions/"+detail.Session.ID+"/messages", "application/json", strings.NewReader(`{"content":"你好"}`))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("send rp message failed: %v", err)
	}
	sseBytes, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if !strings.Contains(string(sseBytes), "event: done") {
		t.Fatalf("expected SSE done event, got: %s", string(sseBytes))
	}

	// Verify turns persisted
	updated, err := st.GetRPSession(detail.Session.ID)
	if err != nil || len(updated.Turns) != 3 {
		t.Fatalf("expected 3 turns (first_mes + user + assistant), got %d (err=%v)", len(updated.Turns), err)
	}
	if updated.Turns[2].ActiveContent() != "你好，冒险者！" {
		t.Fatalf("unexpected assistant content: %q", updated.Turns[2].ActiveContent())
	}

	// 4. Create Novel, Chapter, Stream Generate & Export Markdown
	fake.chunks = []string{"第一章正文内容。"}
	proj, err := st.SaveNovel(model.NovelProject{Title: "星海纪元", Premise: "星际冒险", CharacterIDs: []string{char.ID}})
	if err != nil {
		t.Fatalf("save novel: %v", err)
	}
	ch, err := st.SaveChapter(model.NovelChapter{ProjectID: proj.ID, ChapterNo: 1, Title: "启程", BeatSheet: "主角登船"})
	if err != nil {
		t.Fatalf("save chapter: %v", err)
	}
	// Generate via unified preview -> apply
	dNow, _ := st.GetNovel(proj.ID)
	res, err = http.Post(ts.URL+"/api/novels/"+proj.ID+"/preview", "application/json",
		strings.NewReader(`{"revision":`+itoa(dNow.Project.Revision)+`,"kind":"generate","chapter":"`+ch.ID+`","words":1000}`))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("preview generate chapter failed: %v", err)
	}
	var genPrev struct{ Token string }
	_ = json.NewDecoder(res.Body).Decode(&genPrev)
	res.Body.Close()
	res, err = http.Post(ts.URL+"/api/novels/"+proj.ID+"/apply", "application/json", strings.NewReader(`{"token":"`+genPrev.Token+`"}`))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("apply generate chapter failed: %v", err)
	}
	res.Body.Close()

	md, err := svc.ExportNovelMarkdown(proj.ID)
	if err != nil || !strings.Contains(md, "第一章正文内容。") {
		t.Fatalf("unexpected exported markdown: %q (err=%v)", md, err)
	}

	// 5. Chapter auto-summary via unified preview -> apply
	fake.chunks = []string{"主角登船启程。"}
	dNow, _ = st.GetNovel(proj.ID)
	res, err = http.Post(ts.URL+"/api/novels/"+proj.ID+"/preview", "application/json",
		strings.NewReader(`{"revision":`+itoa(dNow.Project.Revision)+`,"kind":"summary","chapter":"`+ch.ID+`"}`))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("preview summarize chapter failed: %v", err)
	}
	var sumPrev struct{ Token string }
	_ = json.NewDecoder(res.Body).Decode(&sumPrev)
	res.Body.Close()
	res, err = http.Post(ts.URL+"/api/novels/"+proj.ID+"/apply", "application/json", strings.NewReader(`{"token":"`+sumPrev.Token+`"}`))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("apply summarize chapter failed: %v", err)
	}
	res.Body.Close()
	dAfter, _ := st.GetNovel(proj.ID)
	if dAfter.Chapters[0].Summary != "主角登船启程。" {
		t.Fatalf("unexpected chapter summary: %q", dAfter.Chapters[0].Summary)
	}

	// 6. Card V2 PNG import
	cardJSON := `{"spec":"chara_card_v2","spec_version":"2.0","data":{"name":"PNG角色","description":"测试"}}`
	chunkData := append([]byte("chara\x00"), []byte(base64.StdEncoding.EncodeToString([]byte(cardJSON)))...)
	var pngBuf bytes.Buffer
	pngBuf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	_ = binary.Write(&pngBuf, binary.BigEndian, uint32(len(chunkData)))
	pngBuf.WriteString("tEXt")
	pngBuf.Write(chunkData)
	pngBuf.Write([]byte{0, 0, 0, 0}) // dummy CRC

	res, err = http.Post(ts.URL+"/api/characters/import-v2-png", "image/png", &pngBuf)
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("import-v2-png failed: %v", err)
	}
	var pngChar model.CharacterCard
	_ = json.NewDecoder(res.Body).Decode(&pngChar)
	res.Body.Close()
	if pngChar.Name != "PNG角色" {
		t.Fatalf("unexpected png char: %+v", pngChar)
	}

	// 7. TTS status endpoint
	res, err = http.Get(ts.URL + "/api/tts/status")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("tts status failed: %v", err)
	}
	res.Body.Close()
}
