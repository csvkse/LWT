package lint

import (
	"os"
	"path/filepath"
	"testing"

	"linuxwebtool.local/agents-hub/internal/registry"
)

func skill(id, name, desc string) registry.Skill {
	return registry.Skill{ID: id, Name: name, Description: desc, Dir: filepath.Join("/tmp", id), Source: "dir"}
}

func TestAnalyzeCaseDuplicate(t *testing.T) {
	snap := registry.Snapshot{
		Root: "/tmp/root",
		Skills: []registry.Skill{
			skill("ReferenceRAG", "ReferenceRAG", "rag"),
			skill("referencerag", "referencerag", "rag"),
		},
	}
	issues := Analyze(snap)
	found := 0
	for _, issue := range issues {
		if issue.Code == CodeCaseDuplicate {
			found++
		}
	}
	if found != 2 {
		t.Fatalf("case duplicate findings = %d, want 2 (one per colliding skill)", found)
	}
}

// A name that disagrees with its directory in more than case is a warning; a
// case-only difference is informational because it is cosmetic.
func TestAnalyzeNameMismatchSeverity(t *testing.T) {
	dir := t.TempDir()
	snap := registry.Snapshot{Root: dir, Skills: []registry.Skill{
		skill("some-dir", "DifferentName", "x"),
		skill("CaseDir", "casedir", "y"),
	}}
	issues := Analyze(snap)

	severity := map[string]Severity{}
	for _, issue := range issues {
		if issue.Code == CodeNameMismatch {
			severity[issue.Skill] = issue.Severity
		}
	}
	if severity["some-dir"] != SeverityWarn {
		t.Errorf("some-dir mismatch severity = %q, want warn", severity["some-dir"])
	}
	if severity["CaseDir"] != SeverityInfo {
		t.Errorf("CaseDir mismatch severity = %q, want info", severity["CaseDir"])
	}
}

// Non-lowercase directory names collide on case-insensitive filesystems even
// when no sibling collides today.
func TestAnalyzeNonPortableName(t *testing.T) {
	dir := t.TempDir()
	snap := registry.Snapshot{Root: dir, Skills: []registry.Skill{
		skill("ReferenceRAG", "ReferenceRAG", "rag"),
	}}
	for _, issue := range Analyze(snap) {
		if issue.Code == CodeNonPortableName {
			return
		}
	}
	t.Fatal("expected a non-portable name finding")
}

func TestAnalyzeMissingFields(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "skills", "empty")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	snap := registry.Snapshot{Root: dir, Skills: []registry.Skill{
		{ID: "empty", Dir: skillDir, Source: "dir"},
	}}
	issues := Analyze(snap)
	codes := map[string]bool{}
	for _, issue := range issues {
		codes[issue.Code] = true
	}
	if !codes[CodeMissingName] {
		t.Error("missing name not reported")
	}
	if !codes[CodeMissingDesc] {
		t.Error("missing description not reported")
	}
}

func TestAnalyzeBOM(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "bom")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := append([]byte{0xEF, 0xBB, 0xBF}, []byte("---\nname: bom\ndescription: x\n---\n")...)
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), body, 0o644); err != nil {
		t.Fatal(err)
	}
	snap := registry.Snapshot{Root: dir, Skills: []registry.Skill{
		{ID: "bom", Name: "bom", Description: "x", Dir: skillDir, Source: "dir"},
	}}
	issues := Analyze(snap)
	for _, issue := range issues {
		if issue.Code == CodeBOM {
			return
		}
	}
	t.Fatal("BOM not reported")
}

func TestAnalyzeBrokenLink(t *testing.T) {
	dir := t.TempDir()
	snap := registry.Snapshot{Root: dir, Skills: []registry.Skill{
		{ID: "gone", Dir: filepath.Join(dir, "gone"), Source: "symlink", LinkTarget: "/nope"},
	}}
	issues := Analyze(snap)
	for _, issue := range issues {
		if issue.Code == CodeBrokenLink {
			return
		}
	}
	t.Fatal("broken link not reported")
}
