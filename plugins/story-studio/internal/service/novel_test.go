package service_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type author struct{ out string }

func (a *author) StreamChat(_ context.Context, _ llm.RequestOptions, _ func(string) error) (string, error) {
	return a.out, nil
}

func TestChatDoesNotEraseOmittedManuscript(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "book"})
	if err != nil {
		t.Fatal(err)
	}
	body := strings.Repeat("潮声", 22000)
	p, chs, err := st.Commit(p, []model.NovelChapter{
		{ProjectID: p.ID, ChapterNo: 1, ContentMD: "甲😀乙"},
		{ProjectID: p.ID, ChapterNo: 2, ContentMD: body},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ai := &author{fmt.Sprintf(`{"answer":"调整","edits":[{"chapter":"","field":"bible","value":"林舟"},{"chapter":"%s","field":"beat_sheet","value":"回港"}]}`, chs[1].ID)}
	svc := service.New(st, ai)
	req := service.Request{Kind: "chat", Chapter: chs[0].ID, Scope: "book", Instruction: "修改", Revision: p.Revision}
	preview := func() (service.Proposal, error) { return svc.Preview(context.Background(), p.ID, req) }
	plan, err := preview()
	if err != nil {
		t.Fatal(err)
	}
	if plan.Project.Bible != "林舟" || len(plan.Chapters) != 1 || plan.Chapters[0].ContentMD != body {
		t.Fatal("omitted manuscript changed")
	}
	d, _ := st.GetNovel(p.ID)
	if d.Project.Bible != "" {
		t.Fatal("preview persisted")
	}
	req.Scope = "chapter"
	if _, err := preview(); err == nil {
		t.Fatal("escaped scope")
	}
	req.Kind = "ask"
	plan, err = preview()
	if err != nil || plan.Project.Bible != "" || len(plan.Chapters) != 0 {
		t.Fatal("read-only mutated")
	}
	req.Kind = "rewrite"
	req.Start = 1
	req.End = 3
	req.Original = "😀"
	ai.out = "新"
	plan, err = preview()
	if err != nil || plan.Chapters[0].ContentMD != "甲新乙" {
		t.Fatalf("rewrite %v", err)
	}
	req.Start = 2
	if _, err := preview(); err == nil {
		t.Fatal("split surrogate")
	}
	req.Kind = "chat"
	req.Scope = "book"
	edits := []service.Edit{{Field: "title", Value: "新书名"}, {Chapter: chs[0].ID, Field: "content_md", Original: "甲", Value: "丙"}}
	raw, _ := json.Marshal(map[string]any{"edits": edits})
	ai.out = string(raw)
	plan, err = preview()
	if err != nil {
		t.Fatal(err)
	}
	saved, _, err := st.Commit(plan.Project, plan.Chapters, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = st.Commit(plan.Project, plan.Chapters, nil); err == nil {
		t.Fatal("replay")
	}
	req.Kind = "undo"
	req.Revision = saved.Revision
	plan, err = preview()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = st.Commit(plan.Project, plan.Chapters, plan.Remove); err != nil {
		t.Fatal(err)
	}
	d, _ = st.GetNovel(p.ID)
	if d.Project.Title != "book" || d.Chapters[0].ContentMD != "甲😀乙" {
		t.Fatal("undo failed")
	}
}

func TestNovelSplitPreview(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "book", OutlineMD: "分两章"})
	if err != nil {
		t.Fatal(err)
	}
	ai := &author{`[{"chapter_no":1,"title":"启程","beat_sheet":"离开"},{"chapter_no":1,"title":"回港","beat_sheet":"回来"}]`}
	svc := service.New(st, ai)
	req := service.Request{Revision: p.Revision, Kind: "split"}
	if _, err := svc.Preview(context.Background(), p.ID, req); err == nil {
		t.Fatal("duplicate accepted")
	}
	ai.out = strings.Replace(ai.out, `1,"title":"回港"`, `2,"title":"回港"`, 1)
	plan, err := svc.Preview(context.Background(), p.ID, req)
	if err != nil || len(plan.Chapters) != 2 {
		t.Fatalf("plan: %v", err)
	}
	d, _ := st.GetNovel(p.ID)
	if len(d.Chapters) != 0 {
		t.Fatal("preview wrote chapters")
	}
	saved, _, err := st.Commit(plan.Project, plan.Chapters, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Revision = saved.Revision
	plan, err = svc.Preview(context.Background(), p.ID, req)
	if err != nil || len(plan.Chapters) != 0 {
		t.Fatal("duplicate created")
	}
	req.Kind = "chat"
	req.Scope = "book"
	req.Instruction = "再加一章"
	ai.out = `{"answer":"新增第三章","edits":[],"chapters":[{"chapter_no":3,"title":"尾声","beat_sheet":"揭晓"}]}`
	plan, err = svc.Preview(context.Background(), p.ID, req)
	if err != nil || len(plan.Chapters) != 1 || plan.Chapters[0].ChapterNo != 3 {
		t.Fatal("chat chapter creation failed", err)
	}
}

func TestNovelChatRangeAndOrder(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "book"})
	if err != nil {
		t.Fatal(err)
	}
	p, chs, err := st.Commit(p, []model.NovelChapter{{ProjectID: p.ID, ChapterNo: 1}, {ProjectID: p.ID, ChapterNo: 2}, {ProjectID: p.ID, ChapterNo: 3}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ai := &author{fmt.Sprintf(`{"edits":[{"chapter":"%s","field":"append","value":"新正文"}]}`, chs[2].ID)}
	svc := service.New(st, ai)
	req := service.Request{Revision: p.Revision, Scope: "book", ChapterFilter: "1-2", Kind: "chat", Instruction: "追加"}
	preview := func() (service.Proposal, error) { return svc.Preview(context.Background(), p.ID, req) }
	if _, err := preview(); err == nil {
		t.Fatal("range escape")
	}
	req.ChapterFilter = "1，3"
	plan, err := preview()
	if err != nil || len(plan.Chapters) != 1 || plan.Chapters[0].ContentMD != "新正文" {
		t.Fatal("append", err)
	}
	req.ChapterFilter = ""
	ai.out = fmt.Sprintf(`{"edits":[{"chapter":"%s","field":"chapter_no","value":"2"}]}`, chs[0].ID)
	if _, err := preview(); err == nil {
		t.Fatal("duplicate number")
	}
	ai.out = fmt.Sprintf(`{"edits":[{"chapter":"%s","field":"chapter_no","value":"2"},{"chapter":"%s","field":"chapter_no","value":"1"}]}`, chs[0].ID, chs[1].ID)
	plan, err = preview()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Commit(plan.Project, plan.Chapters, nil); err != nil {
		t.Fatal(err)
	}
	d, err := st.GetNovel(p.ID)
	if err != nil || d.Chapters[0].ID != chs[1].ID {
		t.Fatal("reorder failed", err)
	}
}
