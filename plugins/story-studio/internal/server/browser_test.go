package server_test

import (
	"context"
	"io/fs"
	"linuxwebtool.local/story-studio/internal/llm"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"

	studio "linuxwebtool.local/story-studio"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type browserAI struct{}

func (browserAI) StreamChat(ctx context.Context, opts llm.RequestOptions, delta func(string) error) (string, error) {
	system := opts.Messages[0].Content
	out := "改写完成"
	switch {
	case strings.Contains(system, "小说编辑。作品"):
		out = `{"answer":"调整林舟","edits":[{"chapter":"","field":"bible","value":"林舟是船长"}]}`
	case strings.Contains(system, "小说架构师"):
		out = "第一卷：归航"
	case strings.Contains(system, "新增章纲"):
		out = `[{"chapter_no":3,"title":"重逢","beat_sheet":"码头相遇"}]`
	}
	return (&fakeLLM{chunks: []string{out}}).StreamChat(ctx, opts, delta)
}

// Optional local browser test. No live provider or installed plugin required.
func TestNovelBrowser(t *testing.T) {
	if os.Getenv("STORY_BROWSER_TEST") != "1" {
		t.Skip("set STORY_BROWSER_TEST=1 with playwright available")
	}
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.SaveCharacter(model.CharacterCard{Name: "林舟", Description: "船长", FirstMes: "只给 RP 的开场"}); err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveNovel(model.NovelProject{Title: "潮声"})
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 2; i++ {
		if _, err := st.SaveChapter(model.NovelChapter{ProjectID: p.ID, ChapterNo: i, Title: "回港", ContentMD: "第一段\n\n第二段"}); err != nil {
			t.Fatal(err)
		}
	}
	ui, err := fs.Sub(studio.UIAssets, "ui")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(server.New(service.New(st, browserAI{}), server.Options{UI: ui}).Handler())
	defer srv.Close()
	cmd := exec.Command("node", "../../../../tests/frontend/story-studio-browser.cjs", srv.URL)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
}
