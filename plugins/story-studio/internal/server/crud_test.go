package server_test

import (
	"encoding/json"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func TestCRUDChapterDeleteReorderAndUndo(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := server.New(service.New(st, nil), server.Options{}).Handler()

	p, _ := st.SaveNovel(model.NovelProject{Title: "测试长篇"})
	ch1, _ := st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 1, Title: "第一章", ContentMD: "正文一"})
	ch2, _ := st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 2, Title: "第二章", ContentMD: "正文二"})

	// CRUD-02: Reorder chapters [ch2, ch1]
	d, _ := st.GetNovel(p.ID)
	prev := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":`+itoa(d.Project.Revision)+`,"kind":"reorder_chapters","chapter_ids":["`+ch2.ID+`","`+ch1.ID+`"]}`, 200)
	var tok struct{ Token string }
	_ = json.Unmarshal(prev, &tok)
	doJSON(t, h, "POST", "/api/novels/"+p.ID+"/apply", `{"token":"`+tok.Token+`"}`, 200)

	afterReorder, _ := st.GetNovel(p.ID)
	if afterReorder.Chapters[0].ID != ch2.ID || afterReorder.Chapters[0].ChapterNo != 1 {
		t.Fatalf("reorder failed: %+v", afterReorder.Chapters)
	}

	// CRUD-01: Delete ch2 with renumber=true, then undo
	prevDel := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":`+itoa(afterReorder.Project.Revision)+`,"kind":"delete_chapter","chapter":"`+ch2.ID+`","renumber":true}`, 200)
	_ = json.Unmarshal(prevDel, &tok)
	doJSON(t, h, "POST", "/api/novels/"+p.ID+"/apply", `{"token":"`+tok.Token+`"}`, 200)

	afterDel, _ := st.GetNovel(p.ID)
	if len(afterDel.Chapters) != 1 || afterDel.Chapters[0].ID != ch1.ID || afterDel.Chapters[0].ChapterNo != 1 {
		t.Fatalf("delete_chapter failed: %+v", afterDel.Chapters)
	}

	// Undo restores ch2
	prevUndo := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/preview",
		`{"revision":`+itoa(afterDel.Project.Revision)+`,"kind":"undo"}`, 200)
	_ = json.Unmarshal(prevUndo, &tok)
	doJSON(t, h, "POST", "/api/novels/"+p.ID+"/apply", `{"token":"`+tok.Token+`"}`, 200)

	afterUndo, _ := st.GetNovel(p.ID)
	if len(afterUndo.Chapters) != 2 {
		t.Fatalf("undo did not restore deleted chapter: %+v", afterUndo.Chapters)
	}
}

func TestCRUDTrashCloneArchiveCandidateAndPresets(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := server.New(service.New(st, nil), server.Options{}).Handler()

	// CRUD-03: Clone + Soft Trash + Restore novel
	p, _ := st.SaveNovel(model.NovelProject{Title: "原作品"})
	_, _ = st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: 1, Title: "序章", ContentMD: "hello"})

	clonedBytes := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/clone", "", 200)
	var cloned model.NovelDetail
	_ = json.Unmarshal(clonedBytes, &cloned)
	if cloned.Project.ID == p.ID || len(cloned.Chapters) != 1 {
		t.Fatalf("clone novel failed: %+v", cloned)
	}

	trashBytes := doJSON(t, h, "POST", "/api/novels/"+p.ID+"/trash", "", 200)
	var trashItem store.TrashItem
	_ = json.Unmarshal(trashBytes, &trashItem)
	doJSON(t, h, "GET", "/api/novels/"+p.ID, "", 404)
	doJSON(t, h, "POST", "/api/trash/"+trashItem.ID+"/restore", "", 200)
	doJSON(t, h, "GET", "/api/novels/"+p.ID, "", 200)

	// CRUD-04: Archive & Clone Character
	c, _ := st.SaveCharacter(model.CharacterCard{Name: "林舟", Description: "船长"})
	doJSON(t, h, "POST", "/api/characters/"+c.ID+"/archive", `{"archived":true}`, 200)
	gotC, _ := st.GetCharacter(c.ID)
	if !gotC.Archived {
		t.Fatalf("expected archived=true")
	}
	doJSON(t, h, "POST", "/api/characters/"+c.ID+"/clone", "", 200)

	// CRUD-05: Delete single RP candidate, block deleting last one
	sess, _ := st.SaveRPSession(model.RPSession{Title: "试演", Pinned: true}, []model.RPTurn{{
		ID:                 "t1",
		Role:               "assistant",
		ActiveCandidateIdx: 1,
		Candidates:         []model.RPCandidate{{Content: "A"}, {Content: "B"}},
	}})
	doJSON(t, h, "DELETE", "/api/rp/sessions/"+sess.Session.ID+"/turns/t1/candidates/0", "", 200)
	doJSON(t, h, "DELETE", "/api/rp/sessions/"+sess.Session.ID+"/turns/t1/candidates/0", "", 409)

	// CRUD-06: User presets CRUD + builtin protection
	pBytes := doJSON(t, h, "POST", "/api/presets", `{"name":"悬疑文风","mode":"novel","temperature":0.7}`, 200)
	var preset store.UserPreset
	_ = json.Unmarshal(pBytes, &preset)
	doJSON(t, h, "PUT", "/api/presets/"+preset.ID, `{"name":"悬疑文风v2","mode":"novel"}`, 200)
	doJSON(t, h, "DELETE", "/api/presets/"+preset.ID, "", 200)
	doJSON(t, h, "DELETE", "/api/presets/sillytavern-actor", "", 409)
}

func itoa(v int64) string {
	b, _ := json.Marshal(v)
	return string(b)
}
