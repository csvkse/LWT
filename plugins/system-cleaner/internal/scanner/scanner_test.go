package scanner

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/model"
)

func TestHardlinkDeduplication(t *testing.T) {
	dir := t.TempDir()
	orig := filepath.Join(dir, "a.bin")
	link := filepath.Join(dir, "b.bin")
	buf := make([]byte, 64*1024)
	if err := os.WriteFile(orig, buf, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(orig, link); err != nil {
		t.Fatal(err)
	}

	seen := make(map[inodeKey]bool)
	stats := measurePath(context.Background(), dir, seen)
	if stats.fileCount != 2 {
		t.Fatalf("expected 2 files, got %d", stats.fileCount)
	}
	if stats.hardlinkSkipped != 1 {
		t.Fatalf("expected 1 hardlink skipped, got %d", stats.hardlinkSkipped)
	}
	if stats.sharedHardlinks != 1 {
		t.Fatalf("expected 1 sharedHardlinks flag, got %d", stats.sharedHardlinks)
	}
	if stats.blockBytes >= stats.apparentBytes {
		t.Fatalf("expected deduplicated blockBytes (%d) < apparentBytes (%d)", stats.blockBytes, stats.apparentBytes)
	}
}

func TestKondoSiblingMarker(t *testing.T) {
	dir := t.TempDir()
	// Valid .NET project with bin dir
	proj := filepath.Join(dir, "MyApp")
	binWithProj := filepath.Join(proj, "bin")
	if err := os.MkdirAll(binWithProj, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(proj, "MyApp.csproj"), []byte("<Project/>"), 0o644)
	_ = os.WriteFile(filepath.Join(binWithProj, "app.dll"), make([]byte, 8192), 0o644)

	// Unrelated folder also named bin without sibling marker
	unrelated := filepath.Join(dir, "Other", "bin")
	_ = os.MkdirAll(unrelated, 0o755)
	_ = os.WriteFile(filepath.Join(unrelated, "tool"), make([]byte, 8192), 0o644)

	eng := NewEngine(capabilities.NewDetector(nil, nil))
	eng.SkipHostGap = true
	rule := model.Rule{
		ID:             "dev.dotnet.artifacts",
		Category:       "dev_artifacts",
		Title:          ".NET build",
		RiskLevel:      model.RiskReview,
		Action:         model.ActionDelete,
		Enabled:        true,
		Roots:          []string{dir},
		MaxDepth:       4,
		MinSizeBytes:   1024,
		Strategy:       "name_exact",
		Patterns:       []string{"bin"},
		SiblingMarkers: []string{"*.csproj"},
	}
	rep := eng.Run(context.Background(), []model.Rule{rule})
	if len(rep.Findings) != 1 || rep.Findings[0].Path != binWithProj {
		t.Fatalf("expected only %s, got %+v", binWithProj, rep.Findings)
	}
}

func TestELFCoreDumpAndGuideRule(t *testing.T) {
	dir := t.TempDir()
	// Fake ELF ET_CORE little-endian header
	corePath := filepath.Join(dir, "core")
	coreData := make([]byte, 4096)
	copy(coreData[0:4], []byte{0x7f, 'E', 'L', 'F'})
	coreData[5] = 1  // little-endian
	coreData[16] = 4 // ET_CORE
	if err := os.WriteFile(corePath, coreData, 0o644); err != nil {
		t.Fatal(err)
	}
	// Non-core file named core
	nonCoreDir := filepath.Join(dir, "sub")
	_ = os.MkdirAll(nonCoreDir, 0o755)
	_ = os.WriteFile(filepath.Join(nonCoreDir, "core"), make([]byte, 4096), 0o644)

	// Archive dir for guide rule
	arch := filepath.Join(dir, "OldSave")
	_ = os.MkdirAll(arch, 0o755)
	_ = os.WriteFile(filepath.Join(arch, "bak.bin"), make([]byte, 4096), 0o644)

	eng := NewEngine(capabilities.NewDetector(nil, nil))
	eng.SkipHostGap = true
	rules := []model.Rule{
		{
			ID: "residue.core_dump", Title: "core", RiskLevel: model.RiskReview, Action: model.ActionDelete,
			Enabled: true, Roots: []string{dir}, MaxDepth: 3, MinSizeBytes: 1024, Strategy: "core_dump", Patterns: []string{"core"},
		},
		{
			ID: "guide.archive.dirs", Title: "archive", RiskLevel: model.RiskGuide, Action: model.ActionGuideOnly,
			Enabled: true, Roots: []string{dir}, MaxDepth: 2, MinSizeBytes: 1024, Strategy: "archive_dir", Patterns: []string{"OldSave"},
		},
	}
	rep := eng.Run(context.Background(), rules)
	if len(rep.Findings) != 2 {
		t.Fatalf("expected 2 findings, got %+v", rep.Findings)
	}
	var gotCore, gotGuide bool
	for _, f := range rep.Findings {
		if f.Path == corePath && f.Selectable {
			gotCore = true
		}
		if f.Path == arch && !f.Selectable && f.RiskLevel == model.RiskGuide {
			gotGuide = true
		}
	}
	if !gotCore || !gotGuide {
		t.Fatalf("unexpected findings: %+v", rep.Findings)
	}
}
