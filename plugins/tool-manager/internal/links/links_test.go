package links

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"linuxwebtool.local/tool-manager/internal/config"
)

func newTestManager(t *testing.T) (*Manager, config.Config) {
	t.Helper()
	root := t.TempDir()
	home := t.TempDir()
	cfg := config.Config{SFRoot: root, Home: home, OS: runtime.GOOS, Arch: runtime.GOARCH, Libc: "glibc"}
	if err := cfg.Init(); err != nil {
		t.Fatalf("init: %v", err)
	}
	m, err := New(cfg)
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	return m, cfg
}

func TestEnvRuleGeneratesEnvSh(t *testing.T) {
	m, cfg := newTestManager(t)
	_, err := m.Upsert(Rule{
		ID: "gh", ToolID: "gh", Name: "GitHub CLI", Mode: ModeEnv,
		EnvVar: "GH_CONFIG_DIR", SourceSubdir: "gh/config",
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	_, err = m.Upsert(Rule{
		ID: "custom", Mode: ModeEnv, EnvVar: "MY_CUSTOM_DIR", SourceSubdir: "custom/config",
	})
	if err != nil {
		t.Fatalf("upsert custom: %v", err)
	}
	statuses, err := m.Reconcile()
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if len(statuses) != 2 {
		t.Fatalf("statuses = %d, want 2", len(statuses))
	}
	for _, s := range statuses {
		if s.Status != StatusEnvReady {
			t.Fatalf("rule %s status = %q, want env_ready", s.Rule.ID, s.Status)
		}
	}
	raw, err := os.ReadFile(cfg.EnvShPath())
	if err != nil {
		t.Fatalf("read env.sh: %v", err)
	}
	content := string(raw)
	for _, want := range []string{
		"export GH_CONFIG_DIR='" + filepath.Join(cfg.SFRoot, "gh", "config") + "'",
		"export MY_CUSTOM_DIR='" + filepath.Join(cfg.SFRoot, "custom", "config") + "'",
		"export PATH='" + cfg.BinDir() + ":" + cfg.MiseShimsDir() + "':\"$PATH\"",
	} {
		if !contains(content, want) {
			t.Fatalf("env.sh missing %q\n%s", want, content)
		}
	}
}

func contains(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

func requireSymlink(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	if err := os.Symlink(dir, filepath.Join(dir, "probe")); err != nil {
		t.Skipf("symlink unsupported in this environment: %v", err)
	}
}

func TestSymlinkIdempotent(t *testing.T) {
	requireSymlink(t)
	m, cfg := newTestManager(t)
	_, err := m.Upsert(Rule{
		ID: "kube", Mode: ModeSymlink, TargetPath: "~/.kube", SourceSubdir: "kube/config",
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	statuses, err := m.Reconcile()
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if len(statuses) != 1 || statuses[0].Status != StatusOK {
		t.Fatalf("statuses = %+v, want ok", statuses)
	}
	target := filepath.Join(cfg.Home, ".kube")
	dest, err := os.Readlink(target)
	if err != nil {
		t.Fatalf("readlink: %v", err)
	}
	if dest != filepath.Join(cfg.SFRoot, "kube", "config") {
		t.Fatalf("link dest = %q", dest)
	}
	first, err := os.Lstat(target)
	if err != nil {
		t.Fatalf("lstat: %v", err)
	}
	statuses, err = m.Reconcile()
	if err != nil {
		t.Fatalf("second reconcile: %v", err)
	}
	if statuses[0].Status != StatusOK {
		t.Fatalf("second status = %+v", statuses[0])
	}
	second, err := os.Lstat(target)
	if err != nil {
		t.Fatalf("lstat 2: %v", err)
	}
	if !os.SameFile(first, second) {
		t.Fatal("reconcile replaced an already valid symlink")
	}
}

func TestMigrateExistingDirectory(t *testing.T) {
	requireSymlink(t)
	m, cfg := newTestManager(t)
	srcDir := filepath.Join(cfg.Home, ".kube")
	if err := os.MkdirAll(filepath.Join(srcDir, "nested"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "config"), []byte("apiVersion: v1\n"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "nested", "cache.json"), []byte(`{"ok":true}`), 0o644); err != nil {
		t.Fatalf("write nested: %v", err)
	}
	if _, err := m.Upsert(Rule{
		ID: "kube", Mode: ModeSymlink, TargetPath: "~/.kube", SourceSubdir: "kube/config",
	}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	statuses, err := m.Reconcile()
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if statuses[0].Status != StatusOK {
		t.Fatalf("status = %+v, want ok", statuses[0])
	}
	persisted := filepath.Join(cfg.SFRoot, "kube", "config")
	b, err := os.ReadFile(filepath.Join(persisted, "config"))
	if err != nil || string(b) != "apiVersion: v1\n" {
		t.Fatalf("migrated config = %q err=%v", b, err)
	}
	b, err = os.ReadFile(filepath.Join(persisted, "nested", "cache.json"))
	if err != nil || string(b) != `{"ok":true}` {
		t.Fatalf("migrated nested = %q err=%v", b, err)
	}
	info, err := os.Lstat(srcDir)
	if err != nil {
		t.Fatalf("lstat: %v", err)
	}
	if info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("expected symlink after migration")
	}
	if err := os.WriteFile(filepath.Join(srcDir, "newfile"), []byte("x"), 0o644); err != nil {
		t.Fatalf("write through link: %v", err)
	}
	if _, err := os.Stat(filepath.Join(persisted, "newfile")); err != nil {
		t.Fatalf("writes should flow into persisted dir: %v", err)
	}
}

func TestMigrateExistingFile(t *testing.T) {
	requireSymlink(t)
	m, cfg := newTestManager(t)
	target := filepath.Join(cfg.Home, ".toolrc")
	if err := os.WriteFile(target, []byte("keep-me"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	if _, err := m.Upsert(Rule{
		ID: "tool", Mode: ModeSymlink, TargetPath: "~/.toolrc", SourceSubdir: "tool/config",
	}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	statuses, err := m.Reconcile()
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if statuses[0].Status != StatusOK {
		t.Fatalf("status = %+v, want ok", statuses[0])
	}
	b, err := os.ReadFile(target)
	if err != nil || string(b) != "keep-me" {
		t.Fatalf("read through link = %q err=%v", b, err)
	}
	persisted, err := os.ReadFile(filepath.Join(cfg.SFRoot, "tool", "config", ".toolrc"))
	if err != nil || string(persisted) != "keep-me" {
		t.Fatalf("persisted = %q err=%v", persisted, err)
	}
}

func TestStatusConflictBrokenMissing(t *testing.T) {
	requireSymlink(t)
	m, cfg := newTestManager(t)
	// Real dir conflict without reconcile.
	realDir := filepath.Join(cfg.Home, ".real")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if _, err := m.Upsert(Rule{ID: "real", Mode: ModeSymlink, TargetPath: "~/.real", SourceSubdir: "real/config"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// Missing target.
	if _, err := m.Upsert(Rule{ID: "gone", Mode: ModeSymlink, TargetPath: "~/.gone", SourceSubdir: "gone/config"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// Broken symlink.
	broken := filepath.Join(cfg.Home, ".broken")
	if err := os.Symlink(filepath.Join(cfg.SFRoot, "broken", "config"), broken); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := m.Upsert(Rule{ID: "broken", Mode: ModeSymlink, TargetPath: "~/.broken", SourceSubdir: "broken/config"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// Foreign symlink conflict.
	other := filepath.Join(cfg.Home, "other")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatalf("mkdir other: %v", err)
	}
	if err := os.Symlink(other, filepath.Join(cfg.Home, ".foreign")); err != nil {
		t.Fatalf("symlink foreign: %v", err)
	}
	if _, err := m.Upsert(Rule{ID: "foreign", Mode: ModeSymlink, TargetPath: "~/.foreign", SourceSubdir: "foreign/config"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	got := map[string]string{}
	for _, s := range m.List() {
		got[s.Rule.ID] = s.Status
	}
	want := map[string]string{
		"real": StatusConflict, "gone": StatusMissing,
		"broken": StatusBroken, "foreign": StatusConflict,
	}
	for k, w := range want {
		if got[k] != w {
			t.Fatalf("status[%s] = %q, want %q", k, got[k], w)
		}
	}
	if sum := m.Summary(); sum.Total != 4 || sum.Conflict != 2 || sum.Broken != 1 || sum.Missing != 1 {
		t.Fatalf("summary = %+v", sum)
	}
}

func TestDeleteAndPersistence(t *testing.T) {
	m, cfg := newTestManager(t)
	if _, err := m.Upsert(Rule{ID: "gh", Mode: ModeEnv, EnvVar: "GH_CONFIG_DIR", SourceSubdir: "gh/config"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	m2, err := New(cfg)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if len(m2.Rules()) != 1 || m2.Rules()[0].ID != "gh" {
		t.Fatalf("reloaded rules = %+v", m2.Rules())
	}
	ok, err := m2.Delete("gh")
	if err != nil || !ok {
		t.Fatalf("delete = %v, %v", ok, err)
	}
	ok, err = m2.Delete("gh")
	if err != nil || ok {
		t.Fatalf("second delete = %v, %v", ok, err)
	}
}

func TestValidateRejectsBadRules(t *testing.T) {
	bad := []Rule{
		{Mode: "bogus", SourceSubdir: "a"},
		{ID: "x", Mode: ModeEnv, SourceSubdir: "a"},
		{ID: "x", Mode: ModeEnv, EnvVar: "1BAD", SourceSubdir: "a"},
		{ID: "x", Mode: ModeSymlink, SourceSubdir: "a"},
		{ID: "x", Mode: ModeSymlink, TargetPath: "relative/path", SourceSubdir: "a"},
		{ID: "x", Mode: ModeEnv, EnvVar: "X", SourceSubdir: "../escape"},
	}
	for i, r := range bad {
		if _, err := Validate(r); err == nil {
			t.Fatalf("bad rule %d accepted: %+v", i, r)
		}
	}
}

func TestFileConfigExtSymlinkToDirIsConflict(t *testing.T) {
	requireSymlink(t)
	m, cfg := newTestManager(t)
	src := filepath.Join(cfg.SFRoot, "bun", "config")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	target := filepath.Join(cfg.Home, ".bunfig.toml")
	if err := os.Symlink(src, target); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := m.Upsert(Rule{ID: "bun", Mode: ModeSymlink, TargetPath: "~/.bunfig.toml", SourceSubdir: "bun/config"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	list := m.List()
	if len(list) != 1 || list[0].Status != StatusConflict {
		t.Fatalf("expected conflict for .toml symlinked to dir, got %+v", list)
	}
}
