package store

import (
	"errors"
	"linuxwebtool.local/story-studio/internal/model"
	"os"
	"path/filepath"
	"testing"
)

func TestMarkdownWorkspace(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.SaveNovel(model.NovelProject{Title: "书"})
	if err != nil {
		t.Fatal(err)
	}
	p, chs, err := s.Commit(p, []model.NovelChapter{{ProjectID: p.ID, ChapterNo: 1, Title: "序", ContentMD: "甲\n# 二\n"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ch := chs[0]
	dir := s.bookDir(p.ID)
	path := filepath.Join(dir, "private", "chapters", ch.ID+".md")
	b, err := os.ReadFile(path)
	if err != nil || string(b) != "# 序\n\n甲\n# 二\n" {
		t.Fatalf("%q %v", b, err)
	}
	if err = os.WriteFile(path, []byte("# 序\n\n乙"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.Commit(p, chs, nil); !errors.Is(err, ErrConflict) {
		t.Fatal("external overwrite", err)
	}
	fresh, err := s.GetChapter(p.ID, ch.ID)
	if err != nil || fresh.ContentMD != "乙" {
		t.Fatal(fresh, err)
	}
}

func TestMemoryRoundTrip(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.SaveNovel(model.NovelProject{Title: "书", OutlineMD: "总纲", Bible: "世界", RAGBindings: []model.RAGBinding{{KBID: "kb", Role: "story_memory"}}})
	if err != nil {
		t.Fatal(err)
	}
	p, chs, err := s.Commit(p, []model.NovelChapter{{ProjectID: p.ID, ChapterNo: 1, ContentMD: "正文"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	dir := s.bookDir(p.ID)
	chs[0].InMemory = true
	p, chs, err = s.Commit(p, chs, nil)
	if err != nil {
		t.Fatal(err)
	}
	id := chs[0].ID
	if _, err := os.Stat(chapterFile(dir, id, false)); !os.IsNotExist(err) {
		t.Fatal("private duplicate")
	}
	m, err := s.Memory(p.ID, "")
	if err != nil || len(m.Files) != 1 || m.Indexed {
		t.Fatal(m, err)
	}
	if _, err = s.Memory(p.ID, m.Token); err != nil {
		t.Fatal(err)
	}
	path := chapterFile(dir, id, true)
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	chs[0].Summary = "摘要"
	p, chs, err = s.Commit(p, chs, nil)
	if err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatal("rewritten", err)
	}
	if next, e := s.Memory(p.ID, ""); e != nil || !next.Indexed {
		t.Fatal(next, e)
	}
	chs[0].ContentMD = "改稿"
	p, chs, err = s.Commit(p, chs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Memory(p.ID, m.Token); !errors.Is(err, ErrConflict) {
		t.Fatal("stale acknowledgement", err)
	}
	chs[0].InMemory = false
	p, _, err = s.Commit(p, chs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if next, e := s.Memory(p.ID, ""); e != nil || len(next.Files) != 0 || next.Indexed {
		t.Fatal(next, e)
	}
	d, e := s.GetNovel(p.ID)
	if e != nil || d.Project.OutlineMD != "总纲" || d.Project.Bible != "世界" || d.Chapters[0].ContentMD != "改稿" {
		t.Fatal(d, e)
	}
	if err = os.WriteFile(filepath.Join(dir, "memory", "unknown.md"), []byte("draft"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Memory(p.ID, ""); err == nil {
		t.Fatal("unmanaged file accepted")
	}
}

func TestDocumentScopeAndClone(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.SaveNovel(model.NovelProject{Title: "书", OutlineMD: "提纲", Bible: "设定"})
	if err != nil {
		t.Fatal(err)
	}
	p.MemoryDocuments = map[string]bool{"world.md": true}
	p, _, err = s.Commit(p, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	m, err := s.Memory(p.ID, "")
	if err != nil || len(m.Files) != 1 || m.Files["world.md"] == "" {
		t.Fatal(m, err)
	}
	copy, err := s.CloneNovel(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if next, e := s.Memory(copy.Project.ID, ""); e != nil || len(next.Files) != 0 {
		t.Fatal(next, e)
	}
	d, err := s.GetNovel(p.ID)
	if err != nil || d.Project.Bible != "设定" {
		t.Fatal(err)
	}
	d.Project.MemoryDocuments = nil
	if _, _, e := s.Commit(d.Project, nil, nil); e != nil {
		t.Fatal(e)
	}
	if _, err := os.Stat(filepath.Join(m.Path, "world.md")); !os.IsNotExist(err) {
		t.Fatal("shared copy retained")
	}
}
