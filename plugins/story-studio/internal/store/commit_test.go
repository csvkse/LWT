package store

import (
	"errors"
	"path/filepath"
	"sync"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
)

func TestNovelCrashRecovery(t *testing.T) {
	for _, committed := range []bool{false, true} {
		path := t.TempDir()
		st, err := New(path)
		if err != nil {
			t.Fatal(err)
		}
		p, err := st.SaveNovel(model.NovelProject{Title: "初稿"})
		if err != nil {
			t.Fatal(err)
		}
		p, chs, err := st.Commit(p, []model.NovelChapter{{ProjectID: p.ID, ChapterNo: 1, ContentMD: "原文"}}, nil)
		if err != nil {
			t.Fatal(err)
		}
		dir := st.bookDir(p.ID)
		put := func(name string, obj any) {
			t.Helper()
			if err := writeJSON(filepath.Join(dir, name), obj, 0600); err != nil {
				t.Fatal(err)
			}
		}
		put("pending.json", Change{Project: p, Chapters: chs, Added: []string{"new"}})
		ch := chs[0]
		ch.ContentMD = "候选"
		if err := writeChapter(dir, &ch); err != nil {
			t.Fatal(err)
		}
		if err := writeChapter(dir, &model.NovelChapter{ID: "new", ProjectID: p.ID, ChapterNo: 2}); err != nil {
			t.Fatal(err)
		}
		if committed {
			p.Revision++
			put("project.json", p)
		}
		for i := 0; i < 2; i++ {
			restarted, err := New(path)
			if err != nil {
				t.Fatal(err)
			}
			d, err := restarted.GetNovel(p.ID)
			if err != nil {
				t.Fatal(err)
			}
			if committed {
				if len(d.Chapters) != 2 || d.Chapters[0].ContentMD != "候选" {
					t.Fatal("lost commit")
				}
				prev, err := restarted.RestorePlan(d, p.Revision-1)
				if err != nil || prev.Chapters[0].ContentMD != "原文" {
					t.Fatal("lost undo")
				}
			} else if len(d.Chapters) != 1 || d.Chapters[0].ContentMD != "原文" {
				t.Fatal("partial write visible")
			}
		}
	}
}

func TestNovelConcurrentApply(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "book"})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, err := st.Commit(p, []model.NovelChapter{{ChapterNo: 1, ProjectID: p.ID}}, nil)
			results <- err
		}()
	}
	wg.Wait()
	a, b := <-results, <-results
	if !(a == nil && errors.Is(b, ErrConflict) || b == nil && errors.Is(a, ErrConflict)) {
		t.Fatalf("%v, %v", a, b)
	}
}
