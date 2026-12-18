package hub

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func writeFakeNpmPackage(t *testing.T, home, pkg, binName, relTarget string) string {
	t.Helper()
	pkgDir := filepath.Join(home, ".local", "lib", "node_modules", filepath.FromSlash(pkg))
	target := filepath.Join(pkgDir, filepath.FromSlash(relTarget))
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("#!/bin/sh\necho fake\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	pkgJSON := `{"name":"` + pkg + `","bin":{"` + binName + `":"` + relTarget + `"}}`
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"), []byte(pkgJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	return target
}

func TestPublishAgentShimWritesOwnedWrapperWithConfigFallback(t *testing.T) {
	home := t.TempDir()
	vol := t.TempDir()
	if err := os.MkdirAll(filepath.Join(vol, "home", ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	target := writeFakeNpmPackage(t, home, "@anthropic-ai/claude-code", "claude", "bin/claude.exe")
	spec, _ := agentShimSpecFor("claude")

	dest, wrote, err := publishAgentShim(home, vol, spec)
	if err != nil || !wrote {
		t.Fatalf("publishAgentShim: wrote=%v err=%v", wrote, err)
	}
	body, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	text := string(body)
	for _, want := range []string{
		agentShimMarker,
		"CLAUDE_CONFIG_DIR",
		filepath.ToSlash(filepath.Join(vol, "home", ".claude")),
		target,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("shim missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "\r") {
		t.Error("shim contains CR")
	}
	info, err := os.Stat(dest)
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0) {
		t.Errorf("shim is not executable: %v %v", info, err)
	}
}

func TestPublishAgentShimReplacesNpmSymlinkButNotForeignFile(t *testing.T) {
	home := t.TempDir()
	spec, _ := agentShimSpecFor("claude")
	writeFakeNpmPackage(t, home, "@anthropic-ai/claude-code", "claude", "bin/claude.exe")
	binDir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(binDir, "claude")

	// npm-created symlink is ours to replace.
	if err := os.Symlink("../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", dest); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}
	if _, wrote, err := publishAgentShim(home, "", spec); err != nil || !wrote {
		t.Fatalf("replace symlink: wrote=%v err=%v", wrote, err)
	}
	if info, err := os.Lstat(dest); err != nil || info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("expected regular wrapper, got %v %v", info, err)
	}

	// Marker-bearing wrapper can be rewritten.
	if _, wrote, err := publishAgentShim(home, "", spec); err != nil || !wrote {
		t.Fatalf("rewrite wrapper: wrote=%v err=%v", wrote, err)
	}

	// Foreign regular file is left untouched.
	if err := os.WriteFile(dest, []byte("#!/bin/sh\necho operator\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, wrote, err := publishAgentShim(home, "", spec); err != nil || wrote {
		t.Fatalf("foreign file must not be overwritten: wrote=%v err=%v", wrote, err)
	}
	body, _ := os.ReadFile(dest)
	if !strings.Contains(string(body), "echo operator") {
		t.Errorf("foreign file changed: %s", body)
	}

	// Removal only touches marker-bearing wrappers.
	removeOwnedAgentShim(home, spec)
	if _, err := os.Stat(dest); err != nil {
		t.Errorf("foreign file removed: %v", err)
	}
}

func TestEnsureAgentShimsPublishesOnlyInstalledPackages(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	root := t.TempDir()
	vol := filepath.Join(root, "cloudcli")
	if err := os.MkdirAll(filepath.Join(vol, "home", ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFakeNpmPackage(t, home, "@openai/codex", "codex", "bin/codex.js")
	srv := &Server{cfg: Config{VolumeDir: filepath.Join(root, "state")}}
	srv.ensureAgentShims()

	codex := filepath.Join(home, ".local", "bin", "codex")
	body, err := os.ReadFile(codex)
	if err != nil {
		t.Fatalf("codex shim missing: %v", err)
	}
	text := string(body)
	if !strings.Contains(text, agentShimMarker) || !strings.Contains(text, "CODEX_HOME") {
		t.Errorf("unexpected codex shim:\n%s", text)
	}
	if !strings.Contains(text, "exec '") || !strings.Contains(text, "codex.js") {
		t.Errorf("node-run shim should exec through node:\n%s", text)
	}
	if _, err := os.Stat(filepath.Join(home, ".local", "bin", "claude")); err == nil {
		t.Error("claude shim written without claude package installed")
	}
}
