package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolvePrecedence(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(EnvSFRoot, dir)
	if got := Resolve(""); got.SFRoot != filepath.Clean(dir) {
		t.Fatalf("env root = %q, want %q", got.SFRoot, dir)
	}
	flagRoot := filepath.Join(dir, "flag")
	if got := Resolve(flagRoot); got.SFRoot != flagRoot {
		t.Fatalf("flag root = %q, want %q", got.SFRoot, flagRoot)
	}
	t.Setenv(EnvSFRoot, "")
	if got := Resolve(""); got.SFRoot != filepath.Clean(DefaultSFRoot) {
		t.Fatalf("default root = %q, want %q", got.SFRoot, filepath.Clean(DefaultSFRoot))
	}
}

func TestPathsLayout(t *testing.T) {
	root := t.TempDir()
	cfg := Config{SFRoot: root, Home: "/root", OS: "linux", Arch: "amd64", Libc: "glibc"}
	cases := map[string]string{
		cfg.BinDir():                filepath.Join(root, "bin"),
		cfg.MiseConfigDir():         filepath.Join(root, "_mise", "config"),
		cfg.MiseDataDir():           filepath.Join(root, "_mise", "data"),
		cfg.MiseShimsDir():          filepath.Join(root, "_mise", "data", "shims"),
		cfg.MiseCacheDir():          filepath.Join(root, "_mise", "cache"),
		cfg.XdgConfigDir():          filepath.Join(root, "_xdg", "config"),
		cfg.XdgDataDir():            filepath.Join(root, "_xdg", "data"),
		cfg.XdgCacheDir():           filepath.Join(root, "_xdg", "cache"),
		cfg.EnvShPath():             filepath.Join(root, "env.sh"),
		cfg.LinksFile():             filepath.Join(root, "links.json"),
		cfg.SoftwareConfigDir("gh"): filepath.Join(root, "gh", "config"),
	}
	for got, want := range cases {
		if got != want {
			t.Fatalf("path = %q, want %q", got, want)
		}
	}
}

func TestInitCreatesSkeleton(t *testing.T) {
	root := t.TempDir()
	cfg := Config{SFRoot: root}
	if err := cfg.Init(); err != nil {
		t.Fatalf("Init: %v", err)
	}
	for _, dir := range []string{
		cfg.BinDir(), cfg.MiseConfigDir(), cfg.MiseDataDir(), cfg.MiseShimsDir(),
		cfg.MiseCacheDir(), cfg.XdgConfigDir(), cfg.XdgDataDir(), cfg.XdgCacheDir(),
		cfg.SoftwareConfigDir("gh"),
	} {
		st, err := os.Stat(dir)
		if err != nil || !st.IsDir() {
			t.Fatalf("expected dir %s: err=%v", dir, err)
		}
	}
}

func TestRenderEnvSh(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sf_data")
	cfg := Config{SFRoot: root, Home: "/root", OS: "linux", Arch: "amd64", Libc: "glibc"}
	content := cfg.RenderEnvSh(map[string]string{"GH_CONFIG_DIR": "/custom/gh", "FOO": "it's"})
	for _, want := range []string{
		"export SF_DATA_ROOT='" + root + "'",
		"export PATH='" + cfg.BinDir() + ":" + cfg.MiseShimsDir() + "':\"$PATH\"",
		"export MISE_DATA_DIR='" + cfg.MiseDataDir() + "'",
		"export MISE_CONFIG_DIR='" + cfg.MiseConfigDir() + "'",
		"export MISE_CACHE_DIR='" + cfg.MiseCacheDir() + "'",
		"export XDG_CONFIG_HOME='" + cfg.XdgConfigDir() + "'",
		"export XDG_DATA_HOME='" + cfg.XdgDataDir() + "'",
		"export XDG_CACHE_HOME='" + cfg.XdgCacheDir() + "'",
		"export GH_CONFIG_DIR='/custom/gh'",
		"export FOO='it'\\''s'",
	} {
		if !strings.Contains(content, want) {
			t.Fatalf("env.sh missing %q\n%s", want, content)
		}
	}
	if content != cfg.RenderEnvSh(map[string]string{"GH_CONFIG_DIR": "/custom/gh", "FOO": "it's"}) {
		t.Fatal("RenderEnvSh not deterministic")
	}
}

func TestWriteFileAtomic(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "file.txt")
	if err := WriteFileAtomic(path, []byte("hello"), 0o644); err != nil {
		t.Fatalf("WriteFileAtomic: %v", err)
	}
	b, err := os.ReadFile(path)
	if err != nil || string(b) != "hello" {
		t.Fatalf("read back = %q, err=%v", b, err)
	}
}
