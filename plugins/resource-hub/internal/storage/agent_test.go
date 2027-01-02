package storage

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAgentArchiveRetry(t *testing.T) {
	root := t.TempDir()
	s, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err = s.AgentPut("sources", "a", []byte(`{"label":"A"}`)); err != nil {
		t.Fatal(err)
	}
	if err = s.AgentPut("jobs", "j", []byte(`{"status":"pending"}`)); err != nil {
		t.Fatal(err)
	}
	done := []byte(`{"status":"completed"}`)
	files := map[string][]byte{"summary.md": []byte("hello"), "manifest.json": []byte("{}")}
	if _, err = s.db.Exec("CREATE TRIGGER deny_job BEFORE UPDATE ON agent_records BEGIN SELECT RAISE(ABORT, 'fail'); END"); err != nil {
		t.Fatal(err)
	}
	if err = s.CommitAgentArchive("j", done, "test", files); err == nil || len(s.ListFiles()) != 0 {
		t.Fatal("partial commit")
	}
	if _, err = s.db.Exec("DROP TRIGGER deny_job"); err != nil {
		t.Fatal(err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for range 2 {
		if err = s.CommitAgentArchive("j", done, "test", files); err != nil {
			t.Fatal(err)
		}
	}
	if len(s.ListFiles()) != 2 {
		t.Fatal("duplicate or missing files")
	}
	for kind, want := range map[string]string{"jobs": string(done), "sources": `{"label":"A"}`} {
		rows, err := s.AgentList(kind)
		if err != nil || len(rows) != 1 || string(rows[0]) != want {
			t.Fatalf("%s: %q %v", kind, rows, err)
		}
	}
	f, ok := s.GetFile("j-summary.md")
	if !ok || f.MIME != "text/markdown" {
		t.Fatal("missing markdown")
	}
	b, err := os.ReadFile(filepath.Join(root, f.RelativePath))
	if err != nil || string(b) != "hello" {
		t.Fatal("missing archive")
	}
	if err = s.CommitAgentArchive("j2", done, "test", map[string][]byte{"../escape.md": nil}); err == nil {
		t.Fatal("unsafe path")
	}
}
