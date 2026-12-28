package server_test

import (
	"context"
	"errors"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
	"testing"
)

func TestNovelInterruptedAndStale(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "book", OutlineMD: "original"})
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &fakeLLM{chunks: []string{"partial"}})
	_, err = svc.Preview(context.Background(), p.ID, service.Request{Revision: p.Revision, Kind: "outline", OnDelta: func(string) error { return errors.New("cut") }})
	if err == nil {
		t.Fatal("missing interruption")
	}
	d, _ := st.GetNovel(p.ID)
	if d.Project.OutlineMD != "original" {
		t.Error("interruption overwrote original")
	}
	p.Title = "updated"
	if _, err = st.SaveNovel(p); err != nil {
		t.Fatal(err)
	}
	if _, err = st.SaveNovel(p); err == nil {
		t.Error("stale update accepted")
	}
}
