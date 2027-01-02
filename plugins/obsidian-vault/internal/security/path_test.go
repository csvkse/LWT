package security

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestNormalizeRelPathAndEncodedTraversal(t *testing.T) {
	badCases := []string{
		"../secret.md",
		"Projects/../../etc/passwd",
		"/etc/passwd",
		"Projects/%2e%2e/secret.md",
		"Projects/%2E%2E/secret.md",
		"Projects/%252e%252e/secret.md",
		"Projects/a%2fb.md",
		"Projects/a%5cb.md",
		"Projects/a%00b.md",
		"Projects/a\x00b.md",
	}
	for _, raw := range badCases {
		if got, err := NormalizeRelPath(raw); err == nil {
			t.Fatalf("expected error for %q, got %q", raw, got)
		}
	}

	okCases := map[string]string{
		"":                   "",
		".":                  "",
		"Projects/note.md":   "Projects/note.md",
		"Projects\\sub\\a.md": "Projects/sub/a.md",
		"Projects/./note.md": "Projects/note.md",
	}
	for raw, want := range okCases {
		got, err := NormalizeRelPath(raw)
		if err != nil || got != want {
			t.Fatalf("NormalizeRelPath(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
		}
	}
}

func TestIsProtectedSystemPath(t *testing.T) {
	protected := []string{
		".obsidian",
		".obsidian/app.json",
		".git",
		".git/config",
		".lwt-binding.json",
		"Projects/.lwt-binding.json",
		"/.obsidian/workspace.json",
	}
	for _, p := range protected {
		if !IsProtectedSystemPath(p) {
			t.Fatalf("expected %q to be protected", p)
		}
	}

	allowed := []string{
		"",
		"Projects/note.md",
		"obsidian/note.md",
		"git/readme.md",
	}
	for _, p := range allowed {
		if IsProtectedSystemPath(p) {
			t.Fatalf("expected %q NOT to be protected", p)
		}
	}
}

func TestWriteFileAtomicRefusesSymlinkTarget(t *testing.T) {
	dir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "victim.txt")
	if err := os.WriteFile(outside, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(dir, "link.md")
	if err := os.Symlink(outside, linkPath); err != nil {
		t.Fatal(err)
	}

	err := WriteFileAtomic(linkPath, []byte("pwned"), 0o644)
	if !errors.Is(err, ErrSymlinkTarget) {
		t.Fatalf("expected ErrSymlinkTarget, got %v", err)
	}
	got, _ := os.ReadFile(outside)
	if string(got) != "original" {
		t.Fatalf("outside file was modified: %q", string(got))
	}
}

func TestWriteFileAtomicInVaultGuardsAndSuccess(t *testing.T) {
	vaultDir := t.TempDir()
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.md")
	if err := os.WriteFile(outsideFile, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. 正常写入子目录文件
	abs, norm, err := WriteFileAtomicInVault(vaultDir, "Notes/hello.md", []byte("# Hi\n"), 0o644)
	if err != nil {
		t.Fatalf("normal atomic write failed: %v", err)
	}
	if norm != "Notes/hello.md" {
		t.Fatalf("unexpected norm: %q", norm)
	}
	if data, err := os.ReadFile(abs); err != nil || string(data) != "# Hi\n" {
		t.Fatalf("unexpected content: %q %v", string(data), err)
	}

	// 2. 文件级符号链接逃逸拦截
	fileLink := filepath.Join(vaultDir, "evil.md")
	if err := os.Symlink(outsideFile, fileLink); err != nil {
		t.Fatal(err)
	}
	if _, _, err := WriteFileAtomicInVault(vaultDir, "evil.md", []byte("overwrite"), 0o644); !errors.Is(err, ErrPathEscape) {
		t.Fatalf("expected ErrPathEscape for file symlink, got %v", err)
	}

	// 3. 目录级符号链接逃逸拦截
	dirLink := filepath.Join(vaultDir, "escape-dir")
	if err := os.Symlink(outsideDir, dirLink); err != nil {
		t.Fatal(err)
	}
	if _, _, err := WriteFileAtomicInVault(vaultDir, "escape-dir/new.md", []byte("pwn"), 0o644); !errors.Is(err, ErrPathEscape) {
		t.Fatalf("expected ErrPathEscape for dir symlink, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(outsideDir, "new.md")); !os.IsNotExist(err) {
		t.Fatal("file should not have been created outside vault")
	}

	// 4. 编码穿越拦截
	if _, _, err := WriteFileAtomicInVault(vaultDir, "Notes/%2e%2e/%2e%2e/pwn.md", []byte("x"), 0o644); !errors.Is(err, ErrPathEscape) {
		t.Fatalf("expected ErrPathEscape for encoded traversal, got %v", err)
	}
}
