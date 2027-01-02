package api

import (
	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/storage"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAgentTopicAndRecurring(t *testing.T) {
	root := t.TempDir()
	db, e := storage.Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	a := &agentHub{db: db, sources: map[string]agentSource{"s": {ID: "s", Revision: 1, Enabled: true}}}
	var req agentRequest
	req.Input.Kind = "topic"
	req.Input.Title = "主题"
	req.Input.FileIDs = []string{"a", "b"}
	req.SourceID = "s"
	req.Revision = 1
	req.RunAt = time.Now().Add(-time.Hour).Format(time.RFC3339)
	req.RepeatCount = 3
	req.RepeatHours = 24
	for _, id := range req.Input.FileIDs {
		if err := os.WriteFile(filepath.Join(root, "exports", id+".txt"), []byte("资料"+id), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := db.SaveFile(domain.StoredFile{ID: id, Filename: id + ".txt", RelativePath: "exports/" + id + ".txt", Kind: "export"}); err != nil {
			t.Fatal(err)
		}
	}
	text, digest := a.input(req)
	if !strings.Contains(text, "资料a") || !strings.Contains(text, "资料b") || digest == "" {
		t.Fatal(text)
	}
	j := &agentJob{agentRequest: req, ID: "parent", State: "succeeded", Digest: digest}
	a.jobs = []*agentJob{j}
	a.scheduleNext(j)
	a.scheduleNext(j)
	if len(a.jobs) != 2 {
		t.Fatal("duplicate recurrence")
	}
	next := a.jobs[1]
	if next.State != "queued" || next.RepeatCount != 2 {
		t.Fatal(next)
	}
	a.run(next)
	if next.State != "skipped" {
		t.Fatal("unchanged input dispatched")
	}
	req.Input.FileIDs = []string{"a", "a"}
	if _, d := a.input(req); d != "" {
		t.Fatal("duplicate topic input")
	}
}
