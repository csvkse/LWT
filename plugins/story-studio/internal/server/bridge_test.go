package server_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func doJSON(t *testing.T, h http.Handler, method, path, body string, wantCode int) []byte {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != wantCode {
		t.Fatalf("%s %s: got %d, want %d; body=%s", method, path, rr.Code, wantCode, rr.Body.String())
	}
	return rr.Body.Bytes()
}

func TestBridgeNovelToRPAndTimelineReview(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, nil)
	srv := server.New(svc, server.Options{})
	h := srv.Handler()

	// Create novel + 1 local person + 2 chapters (chapter 2 has future spoiler)
	p, err := st.SaveNovel(model.NovelProject{Title: "海港迷案"})
	if err != nil {
		t.Fatal(err)
	}
	prevBytes := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":1,"kind":"cast","mode":"local","person":{"name":"林舟","description":"水手","personality":"冷静"}}`, 200)
	var prevResp struct{ Token string }
	_ = json.Unmarshal(prevBytes, &prevResp)
	doJSON(t, h, "POST", "/api/novels/"+p.ID+"/apply", `{"token":"`+prevResp.Token+`"}`, 200)

	ch1, err := st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 1, Title: "初到海港", Summary: "林舟抵达蓝色海港。"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 2, Title: "秘密揭晓", Summary: "未来秘密：密室钥匙藏在灯塔下。"})
	if err != nil {
		t.Fatal(err)
	}

	// ISO-04: Preview RP from chapter 1 (must NOT include chapter 2 spoiler)
	rpPrev := doJSON(t, h, "POST", "/api/rp/sessions/preview",
		`{"novel_id":"`+p.ID+`","upto_chapter_id":"`+ch1.ID+`","idempotency_key":"idem_ch1"}`, 200)
	if strings.Contains(string(rpPrev), "密室钥匙") {
		t.Fatalf("spoiler leaked into RP preview: %s", string(rpPrev))
	}
	var rpPrevResp struct{ Token string }
	_ = json.Unmarshal(rpPrev, &rpPrevResp)

	// Apply RP session
	rpApplied := doJSON(t, h, "POST", "/api/rp/sessions/apply", `{"token":"`+rpPrevResp.Token+`"}`, 200)
	var rpDetail model.RPSessionDetail
	_ = json.Unmarshal(rpApplied, &rpDetail)
	if !rpDetail.Session.Pinned || rpDetail.Session.SourceChapterNo != 1 {
		t.Fatalf("unexpected RP session: %+v", rpDetail.Session)
	}

	// Idempotency check: preview + apply with same idempotency_key returns same session ID
	rpPrev2 := doJSON(t, h, "POST", "/api/rp/sessions/preview",
		`{"novel_id":"`+p.ID+`","upto_chapter_id":"`+ch1.ID+`","idempotency_key":"idem_ch1"}`, 200)
	var rpPrevResp2 struct{ Token string }
	_ = json.Unmarshal(rpPrev2, &rpPrevResp2)
	rpApplied2 := doJSON(t, h, "POST", "/api/rp/sessions/apply", `{"token":"`+rpPrevResp2.Token+`"}`, 200)
	var rpDetail2 model.RPSessionDetail
	_ = json.Unmarshal(rpApplied2, &rpDetail2)
	if rpDetail2.Session.ID != rpDetail.Session.ID {
		t.Fatalf("idempotency failed: got %s, want %s", rpDetail2.Session.ID, rpDetail.Session.ID)
	}

	// Reorder chapter 1 -> chapter 3, verify GET /api/rp/sessions/{id}/cast flags needs_review
	ch1.ChapterNo = 3
	if _, err := st.SaveChapter(ch1); err != nil {
		t.Fatal(err)
	}
	castBytes := doJSON(t, h, "GET", "/api/rp/sessions/"+rpDetail.Session.ID+"/cast", "", 200)
	var rpCast store.RPCastReport
	_ = json.Unmarshal(castBytes, &rpCast)
	if !rpCast.NeedsReview {
		t.Fatalf("expected needs_review=true after chapter reorder, got %+v", rpCast)
	}
}

func TestBridgeRPToNovelImportAndIdempotency(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, nil)
	srv := server.New(svc, server.Options{})
	h := srv.Handler()

	// Create RP session with 1 turn containing 2 candidates (only active should be imported)
	c, _ := st.SaveCharacter(model.CharacterCard{Name: "林舟", Description: "船长", Personality: "冷静"})
	sess, err := st.SaveRPSession(model.RPSession{
		Title:        "海港试演",
		Pinned:       true,
		CharacterIDs: []string{c.ID},
		FixedCharacters: []model.CharacterCard{c},
		AuthorNote:   "私密作者注SECRET_NOTE",
	}, []model.RPTurn{{
		ID:                 "turn_1",
		Role:               "assistant",
		SpeakerID:          c.ID,
		SpeakerName:        "林舟",
		ActiveCandidateIdx: 1,
		Candidates: []model.RPCandidate{
			{Content: "未选中候选UNSELECTED_999"},
			{Content: "暴风雨要来了，收帆！"},
		},
	}})
	if err != nil {
		t.Fatal(err)
	}

	p, _ := st.SaveNovel(model.NovelProject{Title: "航海日志"})

	// ISO-07: Import selected turn into novel bible
	prevBytes := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":1,"kind":"import_excerpt","session_id":"`+sess.Session.ID+`","turn_ids":["turn_1"],"target_kind":"bible","idempotency_key":"imp_1"}`, 200)
	if strings.Contains(string(prevBytes), "UNSELECTED_999") || strings.Contains(string(prevBytes), "SECRET_NOTE") {
		t.Fatalf("leaked unselected candidate or author note: %s", string(prevBytes))
	}
	var prevResp struct{ Token string }
	_ = json.Unmarshal(prevBytes, &prevResp)
	doJSON(t, h, "POST", "/api/novels/"+p.ID+"/apply", `{"token":"`+prevResp.Token+`"}`, 200)

	after, _ := st.GetNovel(p.ID)
	if !strings.Contains(after.Project.Bible, "暴风雨要来了") {
		t.Fatalf("expected imported text in bible, got %q", after.Project.Bible)
	}

	// Retry with same idempotency_key -> no duplicate write (empty token)
	prev2 := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":2,"kind":"import_excerpt","session_id":"`+sess.Session.ID+`","turn_ids":["turn_1"],"target_kind":"bible","idempotency_key":"imp_1"}`, 200)
	var prevResp2 struct{ Token string }
	_ = json.Unmarshal(prev2, &prevResp2)
	if prevResp2.Token != "" {
		t.Fatalf("expected empty token on idempotent retry, got %q", prevResp2.Token)
	}
}

func TestOverrideAndConflictResolution(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, nil)
	srv := server.New(svc, server.Options{})
	h := srv.Handler()

	c, _ := st.SaveCharacter(model.CharacterCard{Name: "林舟", Description: "船长", Personality: "冷静"})
	p, _ := st.SaveNovel(model.NovelProject{Title: "平行海港"})

	// Bind with override (description overridden, personality inherited)
	prevBytes := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":1,"kind":"cast","mode":"override","source_id":"`+c.ID+`","person":{"overrides":{"description":"退役船长"}}}`, 200)
	var prevResp struct{ Token string }
	_ = json.Unmarshal(prevBytes, &prevResp)
	doJSON(t, h, "POST", "/api/novels/"+p.ID+"/apply", `{"token":"`+prevResp.Token+`"}`, 200)

	// Shared card deletion must still be blocked (usage.Books == 1)
	doJSON(t, h, "DELETE", "/api/characters/"+c.ID, "", 409)

	// Update shared card -> triggers conflict on description
	c.Description = "探险家"
	c.Personality = "果断"
	c, _ = st.SaveCharacter(c)

	castBytes := doJSON(t, h, "GET", "/api/novels/"+p.ID+"/cast", "", 200)
	var report store.NovelCastReport
	_ = json.Unmarshal(castBytes, &report)
	if report.ConflictCount != 1 || len(report.Characters) != 1 || report.Characters[0].Health != "conflict" {
		t.Fatalf("expected conflict in cast report, got %+v", report)
	}

	// Resolve conflict: keep local description, sync revision
	resPrev := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":2,"kind":"cast","mode":"resolve","source_id":"`+c.ID+`","resolve_fields":{"description":"local"}}`, 200)
	var resResp struct{ Token string }
	_ = json.Unmarshal(resPrev, &resResp)
	doJSON(t, h, "POST", "/api/novels/"+p.ID+"/apply", `{"token":"`+resResp.Token+`"}`, 200)

	castBytes2 := doJSON(t, h, "GET", "/api/novels/"+p.ID+"/cast", "", 200)
	var report2 store.NovelCastReport
	_ = json.Unmarshal(castBytes2, &report2)
	if report2.ConflictCount != 0 || report2.Characters[0].Description != "退役船长" || report2.Characters[0].Personality != "果断" {
		t.Fatalf("expected resolved cast with local description and remote personality, got %+v", report2)
	}
}
