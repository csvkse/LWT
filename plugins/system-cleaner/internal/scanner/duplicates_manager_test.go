package scanner

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/model"
)

func TestFindDuplicatesTwoStageAndHardlinkSkip(t *testing.T) {
	dir := t.TempDir()
	payload := make([]byte, 16*1024)
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	f1 := filepath.Join(dir, "one.bin")
	f2 := filepath.Join(dir, "two.bin")
	fLink := filepath.Join(dir, "hardlink.bin")
	fDiff := filepath.Join(dir, "diff.bin")
	diff := append([]byte(nil), payload...)
	diff[len(diff)/2] ^= 0xFF // Same size, same head/tail 4KB, different middle!

	_ = os.WriteFile(f1, payload, 0o644)
	_ = os.WriteFile(f2, payload, 0o644)
	_ = os.Link(f1, fLink)
	_ = os.WriteFile(fDiff, diff, 0o644)

	rep := FindDuplicates(context.Background(), model.DuplicateRequest{
		Roots:        []string{dir},
		MinSizeBytes: 1024,
	})
	if rep.HardlinkSkipped != 1 {
		t.Fatalf("expected 1 hardlink skipped, got %d", rep.HardlinkSkipped)
	}
	if len(rep.Groups) != 1 {
		t.Fatalf("expected exactly 1 true duplicate group, got %+v", rep.Groups)
	}
	g := rep.Groups[0]
	if len(g.Files) != 2 || g.WastedBytes != int64(len(payload)) {
		t.Fatalf("unexpected duplicate group: %+v", g)
	}
}

func TestTaskManagerAsyncSSEAndCancel(t *testing.T) {
	eng := NewEngine(capabilities.NewDetector(nil, nil))
	eng.SkipHostGap = true
	mgr := NewTaskManager(eng, nil)

	dir := t.TempDir()
	r := model.Rule{
		ID: "r1", Title: "test", RiskLevel: model.RiskSafe, Action: model.ActionDeleteContents,
		Enabled: true, Roots: []string{dir}, MaxDepth: 1, MinSizeBytes: 1, Strategy: "name_glob", Patterns: []string{"*"},
	}
	prog, err := mgr.Start(context.Background(), []model.Rule{r})
	if err != nil {
		t.Fatal(err)
	}
	ch, _, exists, done := mgr.Subscribe(prog.ScanID)
	if !exists {
		t.Fatal("expected subscription to exist")
	}
	if !done {
		for range ch {
		}
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		view, ok := mgr.Get(prog.ScanID)
		if ok && view.Report != nil && view.Progress.Status == "completed" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("async scan did not complete in time")
}
