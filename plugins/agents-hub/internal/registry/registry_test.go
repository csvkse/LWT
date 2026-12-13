package registry

import (
	"os"
	"path/filepath"
	"testing"
)

// writeSkill creates a skill directory with the given manifest body.
func writeSkill(t *testing.T, root, id, manifest string) {
	t.Helper()
	dir := filepath.Join(root, "skills", id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir skill: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(manifest), 0o644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
}

func TestScanParsesFrontMatter(t *testing.T) {
	root := t.TempDir()
	writeSkill(t, root, "alpha", "---\nname: alpha\ndescription: does a thing\n---\n\n# Alpha\n")
	if err := os.WriteFile(filepath.Join(root, "CLAUDE.md"), []byte("# Global\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	snap, err := Scan(root)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	if len(snap.Skills) != 1 {
		t.Fatalf("skills = %d, want 1", len(snap.Skills))
	}
	skill := snap.Skills[0]
	if skill.Name != "alpha" {
		t.Errorf("name = %q, want alpha", skill.Name)
	}
	if skill.Description != "does a thing" {
		t.Errorf("description = %q", skill.Description)
	}
	if skill.Hash == "" {
		t.Error("hash is empty")
	}
	if len(snap.Prompts) != 1 {
		t.Errorf("prompts = %d, want 1", len(snap.Prompts))
	}
}

// A BOM must not prevent parsing: the field is still read, and lint reports the
// BOM separately.
func TestScanToleratesBOM(t *testing.T) {
	root := t.TempDir()
	body := "\uFEFF---\nname: beta\ndescription: bom skill\n---\n"
	writeSkill(t, root, "beta", body)

	snap, err := Scan(root)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	if len(snap.Skills) != 1 || snap.Skills[0].Name != "beta" {
		t.Fatalf("unexpected skills: %+v", snap.Skills)
	}
}

func TestScanMissingRoot(t *testing.T) {
	snap, err := Scan(filepath.Join(t.TempDir(), "absent"))
	if err != ErrRootMissing {
		t.Fatalf("err = %v, want ErrRootMissing", err)
	}
	if !snap.Missing {
		t.Error("Missing flag not set")
	}
}

func TestScanReportsDanglingLink(t *testing.T) {
	root := t.TempDir()
	skills := filepath.Join(root, "skills")
	if err := os.MkdirAll(skills, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "gone"), filepath.Join(skills, "dangling")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	snap, err := Scan(root)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	if len(snap.Skills) != 1 || snap.Skills[0].Source != "symlink" {
		t.Fatalf("unexpected: %+v", snap.Skills)
	}
}
