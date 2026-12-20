package packer

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/remote-build/internal/model"
)

func initGitRepo(t *testing.T, dir string) {
	t.Helper()
	cmds := [][]string{
		{"init", "-b", "main"},
		{"config", "user.email", "test@example.com"},
		{"config", "user.name", "Test User"},
	}
	for _, args := range cmds {
		c := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v %s", args, err, string(out))
		}
	}
}

func commitAll(t *testing.T, dir string) {
	t.Helper()
	for _, args := range [][]string{{"add", "-A"}, {"commit", "-m", "init"}} {
		c := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v %s", args, err, string(out))
		}
	}
}

func TestNonGitDirRejected(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\n"), 0o644)
	_, err := BuildPlan(context.Background(), model.ProjectConfig{
		ID:             "nongit",
		Name:           "nongit",
		LocalSourceDir: dir,
	}, model.HostConfig{ID: "h1", RemoteBaseDir: "/var/lib/lwt-build"})
	if err == nil {
		t.Fatalf("expected non-Git directory to be rejected under mandatory Git policy")
	}
}

func TestPlanPackAndTarSlipDefense(t *testing.T) {
	dir := t.TempDir()
	initGitRepo(t, dir)
	_ = os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".gitignore"), []byte("bin/\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "bin"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "bin", "out"), []byte("artifact"), 0o755)
	commitAll(t, dir)
	// Untracked sensitive file must be blocked.
	_ = os.WriteFile(filepath.Join(dir, ".env"), []byte("SECRET=abc"), 0o600)

	prep, err := BuildPlan(context.Background(), model.ProjectConfig{
		ID:             "demo",
		Name:           "demo",
		LocalSourceDir: dir,
	}, model.HostConfig{ID: "h1", RemoteBaseDir: "/var/lib/lwt-build"})
	if err != nil {
		t.Fatalf("BuildPlan failed: %v", err)
	}
	if !prep.Plan.CanProceed || prep.Plan.ArtifactPolicy != model.ArtifactRemoteOnly {
		t.Fatalf("unexpected plan: %+v", prep.Plan)
	}
	if len(prep.Plan.BlockedSecrets) != 1 {
		t.Fatalf("expected .env blocked, got %+v", prep.Plan.BlockedSecrets)
	}

	var buf bytes.Buffer
	dirty, n, err := PackTarGzip(context.Background(), prep, &buf)
	if err != nil || dirty || n == 0 {
		t.Fatalf("PackTarGzip failed: dirty=%v n=%d err=%v", dirty, n, err)
	}

	extractDir := t.TempDir()
	if err := SafeExtractTarGzip(bytes.NewReader(buf.Bytes()), extractDir); err != nil {
		t.Fatalf("SafeExtractTarGzip failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(extractDir, ".env")); err == nil {
		t.Fatalf(".env should never be extracted")
	}

	var bad bytes.Buffer
	gzw := gzip.NewWriter(&bad)
	tw := tar.NewWriter(gzw)
	_ = tw.WriteHeader(&tar.Header{Name: "../evil.txt", Size: 4, Mode: 0o644, Typeflag: tar.TypeReg})
	_, _ = tw.Write([]byte("evil"))
	_ = tw.Close()
	_ = gzw.Close()
	if err := SafeExtractTarGzip(bytes.NewReader(bad.Bytes()), extractDir); err == nil {
		t.Fatalf("expected tar-slip archive to be rejected")
	}
}

func TestDockerIgnoreDriftAndRespect(t *testing.T) {
	dir := t.TempDir()
	initGitRepo(t, dir)
	_ = os.WriteFile(filepath.Join(dir, "Dockerfile"), []byte("FROM scratch\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "docs.md"), []byte("readme\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".dockerignore"), []byte("docs.md\n"), 0o644)
	commitAll(t, dir)

	host := model.HostConfig{ID: "h1", RemoteBaseDir: "/var/lib/lwt-build"}
	pDrift, err := BuildPlan(context.Background(), model.ProjectConfig{
		ID:             "dk",
		Name:           "dk",
		LocalSourceDir: dir,
		CachePreset:    model.CacheDockerBuildKit,
		BuildCommand:   "docker build -t demo .",
	}, host)
	if err != nil {
		t.Fatal(err)
	}
	if pDrift.Plan.FileCount != 4 || len(pDrift.Plan.Warnings) == 0 {
		t.Fatalf("expected drift warning and 4 files, got %+v", pDrift.Plan)
	}

	pRespect, err := BuildPlan(context.Background(), model.ProjectConfig{
		ID:                  "dk",
		Name:                "dk",
		LocalSourceDir:      dir,
		CachePreset:         model.CacheDockerBuildKit,
		BuildCommand:        "docker build -t demo .",
		RespectDockerIgnore: true,
	}, host)
	if err != nil {
		t.Fatal(err)
	}
	if pRespect.Plan.FileCount != 3 {
		t.Fatalf("expected docs.md excluded when RespectDockerIgnore=true, got %d files", pRespect.Plan.FileCount)
	}
}

func TestDockerIgnoreWhitelistNegationSemantics(t *testing.T) {
	dir := t.TempDir()
	initGitRepo(t, dir)
	_ = os.WriteFile(filepath.Join(dir, "Dockerfile"), []byte("FROM scratch\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module demo\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "cmd"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "cmd", "main.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "secret.txt"), []byte("ignore me\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".dockerignore"), []byte("*\n!Dockerfile\n!go.mod\n!cmd/**\n"), 0o644)
	commitAll(t, dir)

	p, err := BuildPlan(context.Background(), model.ProjectConfig{
		ID:                  "wl",
		Name:                "wl",
		LocalSourceDir:      dir,
		CachePreset:         model.CacheDockerBuildKit,
		BuildCommand:        "docker build -t demo .",
		RespectDockerIgnore: true,
	}, model.HostConfig{ID: "h1", RemoteBaseDir: "/var/lib/lwt-build"})
	if err != nil {
		t.Fatal(err)
	}
	if p.Plan.FileCount != 3 {
		t.Fatalf("expected moby/patternmatcher whitelist to keep Dockerfile, go.mod, cmd/main.go (3 files), got %d (%+v)", p.Plan.FileCount, p.Files)
	}
}

func TestPackDirectTarGzipNonGitSafetyAndDeterminism(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".gitignore"), []byte("ignored.log\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "ignored.log"), []byte("junk\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".env.local"), []byte("SECRET=fake\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "node_modules", "pkg"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "node_modules", "pkg", "index.js"), []byte("module.exports={}\n"), 0o644)
	_ = os.Symlink("/etc/passwd", filepath.Join(dir, "escape.link"))

	res1, err := PackDirectTarGzip(context.Background(), dir, false, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	res2, err := PackDirectTarGzip(context.Background(), dir, false, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	if res1.SourceDigest == "" || res1.SourceDigest != res2.SourceDigest {
		t.Fatalf("expected deterministic non-empty sourceDigest, got %q vs %q", res1.SourceDigest, res2.SourceDigest)
	}
	if res1.FileCount != 2 { // main.go + .gitignore
		t.Fatalf("expected 2 files (main.go, .gitignore), got %d (blocked=%v, warnings=%v)", res1.FileCount, res1.BlockedSecrets, res1.Warnings)
	}
	if len(res1.BlockedSecrets) != 1 || !strings.Contains(res1.BlockedSecrets[0], ".env.local") {
		t.Fatalf("expected .env.local blocked, got %v", res1.BlockedSecrets)
	}
	if len(res1.Warnings) != 1 || !strings.Contains(res1.Warnings[0], "escape.link") {
		t.Fatalf("expected symlink skipped warning, got %v", res1.Warnings)
	}

	plan, err := BuildPlan(context.Background(), model.ProjectConfig{
		ID:             "dt-1",
		Name:           "dt-1",
		SourceMode:     model.SourceModeDirectTar,
		LocalSourceDir: dir,
	}, model.HostConfig{ID: "h1", RemoteBaseDir: "/var/lib/lwt-build"})
	if err != nil {
		t.Fatal(err)
	}
	if !plan.Plan.CanProceed || plan.Plan.SourceTreeHash != res1.SourceDigest {
		t.Fatalf("unexpected direct_tar BuildPlan: %+v", plan.Plan)
	}
}
