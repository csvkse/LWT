package planner

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"linuxwebtool.local/system-cleaner/internal/model"
)

func TestValidatePathSafety(t *testing.T) {
	bad := []string{
		"/",
		"/etc/passwd",
		"/var/lib/docker/overlay2",
		"/app/data/plugins/net-doctor",
		"/data/lwt/works/repo/.git",
		"/data/lwt/works/repo/.git/objects",
		"relative/path",
	}
	for _, p := range bad {
		if err := ValidatePathSafety(p); err == nil {
			t.Errorf("expected %q to be rejected", p)
		}
	}
	if err := ValidatePathSafety("/data/lwt/home/.npm/_cacache"); err != nil {
		t.Errorf("expected cache path to be allowed, got: %v", err)
	}
}

func TestPlanRejectsGuideAndProtectsTOCTOU(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	_ = os.MkdirAll(cacheDir, 0o755)
	_ = os.WriteFile(filepath.Join(cacheDir, "item.bin"), make([]byte, 4096), 0o644)

	guideDir := filepath.Join(dir, "OldSave")
	_ = os.MkdirAll(guideDir, 0o755)

	scan := model.ScanReport{
		ID: "scan-1",
		Findings: []model.Finding{
			{ID: "f-safe", RuleID: "r1", Path: cacheDir, RiskLevel: model.RiskSafe, Action: model.ActionDeleteContents, Selectable: true, ReclaimableBytes: 4096},
			{ID: "f-guide", RuleID: "r2", Path: guideDir, RiskLevel: model.RiskGuide, Action: model.ActionGuideOnly, Selectable: false, ReclaimableBytes: 4096},
		},
	}

	pl := NewPlanner()
	if _, err := pl.CreatePlan(scan, []string{"f-guide"}); err == nil {
		t.Fatal("expected guide-only item to be rejected from plan")
	}

	plan, err := pl.CreatePlan(scan, []string{"f-safe", "f-guide"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(plan.Items) != 1 || len(plan.Rejected) != 1 {
		t.Fatalf("expected 1 accepted & 1 rejected, got %+v", plan)
	}

	// Refuse unconfirmed apply
	if _, err := pl.Apply(plan.ID, plan.ArgsHash, false); err == nil {
		t.Fatal("expected unconfirmed apply to fail")
	}
	// Refuse bad argsHash
	if _, err := pl.Apply(plan.ID, "wrong", true); err == nil {
		t.Fatal("expected wrong argsHash to fail")
	}

	// Normal apply: delete_contents keeps cacheDir itself
	entry, err := pl.Apply(plan.ID, plan.ArgsHash, true)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}
	if entry.Succeeded != 1 || entry.Failed != 0 {
		t.Fatalf("unexpected audit entry: %+v", entry)
	}
	if _, err := os.Stat(cacheDir); err != nil {
		t.Fatalf("expected cacheDir to remain after delete_contents: %v", err)
	}
	entries, _ := os.ReadDir(cacheDir)
	if len(entries) != 0 {
		t.Fatalf("expected cacheDir to be empty, got %d entries", len(entries))
	}

	// TOCTOU symlink test
	realTarget := filepath.Join(dir, "real")
	symPath := filepath.Join(dir, "symtarget")
	_ = os.MkdirAll(realTarget, 0o755)
	_ = os.WriteFile(filepath.Join(realTarget, "keep.txt"), []byte("important"), 0o644)
	_ = os.MkdirAll(symPath, 0o755)

	scan2 := model.ScanReport{
		ID:       "scan-2",
		Findings: []model.Finding{{ID: "f-sym", RuleID: "r1", Path: symPath, RiskLevel: model.RiskSafe, Action: model.ActionDelete, Selectable: true}},
	}
	plan2, err := pl.CreatePlan(scan2, []string{"f-sym"})
	if err != nil {
		t.Fatal(err)
	}
	// Swap target with symlink after plan creation
	_ = os.RemoveAll(symPath)
	if err := os.Symlink(realTarget, symPath); err != nil {
		t.Fatal(err)
	}
	entry2, err := pl.Apply(plan2.ID, plan2.ArgsHash, true)
	if err != nil {
		t.Fatal(err)
	}
	if entry2.Failed != 1 {
		t.Fatalf("expected TOCTOU symlink to fail, got %+v", entry2)
	}
	if _, err := os.Stat(filepath.Join(realTarget, "keep.txt")); err != nil {
		t.Fatal("symlink target must NOT be deleted")
	}

	// Expiry check
	plan3, _ := pl.CreatePlan(scan2, []string{"f-sym"})
	pl.mu.Lock()
	pl.plans[plan3.ID].ExpiresAt = time.Now().Add(-time.Second)
	pl.mu.Unlock()
	if _, err := pl.Apply(plan3.ID, plan3.ArgsHash, true); err == nil {
		t.Fatal("expected expired plan to be rejected")
	}
}
