package links

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func writeFakeShim(t *testing.T, shimsDir, name, body string) string {
	t.Helper()
	if err := os.MkdirAll(shimsDir, 0o755); err != nil {
		t.Fatalf("mkdir shims: %v", err)
	}
	path := filepath.Join(shimsDir, name)
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatalf("write shim %s: %v", name, err)
	}
	return path
}

func TestSyncBinWrappersCreatesAndCleansWrappers(t *testing.T) {
	m, cfg := newTestManager(t)
	shimsDir := cfg.MiseShimsDir()
	writeFakeShim(t, shimsDir, "gh", "#!/bin/sh\necho gh\n")
	writeFakeShim(t, shimsDir, "jq", "#!/bin/sh\necho jq\n")

	miseBin := cfg.MiseBinaryPath()
	miseBody := "#!/bin/sh\necho mise\n"
	if err := os.WriteFile(miseBin, []byte(miseBody), 0o755); err != nil {
		t.Fatalf("write mise binary: %v", err)
	}
	userBin := filepath.Join(cfg.BinDir(), "custom")
	userBody := "#!/bin/sh\necho user\n"
	if err := os.WriteFile(userBin, []byte(userBody), 0o755); err != nil {
		t.Fatalf("write user binary: %v", err)
	}

	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	for _, name := range []string{"gh", "jq"} {
		path := filepath.Join(cfg.BinDir(), name)
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read wrapper %s: %v", name, err)
		}
		content := string(raw)
		if !strings.Contains(content, WrapperMarker) {
			t.Fatalf("wrapper %s missing marker:\n%s", name, content)
		}
		wantExec := "exec '" + filepath.Join(shimsDir, name) + "' \"$@\""
		if !strings.Contains(content, wantExec) {
			t.Fatalf("wrapper %s missing %q:\n%s", name, wantExec, content)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat wrapper %s: %v", name, err)
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			t.Fatalf("wrapper %s not executable: %v", name, info.Mode())
		}
	}
	if raw, _ := os.ReadFile(miseBin); string(raw) != miseBody {
		t.Fatalf("bin/mise was overwritten: %q", raw)
	}
	if raw, _ := os.ReadFile(userBin); string(raw) != userBody {
		t.Fatalf("user binary was overwritten: %q", raw)
	}
	if _, err := os.Stat(filepath.Join(cfg.BinDir(), "mise")); err != nil {
		t.Fatalf("bin/mise missing: %v", err)
	}

	// Removing a shim and reconciling must drop its stale managed wrapper only.
	if err := os.Remove(filepath.Join(shimsDir, "jq")); err != nil {
		t.Fatalf("remove shim jq: %v", err)
	}
	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("second reconcile: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfg.BinDir(), "jq")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale wrapper jq not removed: err=%v", err)
	}
	if raw, _ := os.ReadFile(userBin); string(raw) != userBody {
		t.Fatalf("user binary removed or overwritten: %q", raw)
	}
	if _, err := os.Stat(filepath.Join(cfg.BinDir(), "gh")); err != nil {
		t.Fatalf("gh wrapper missing after second reconcile: %v", err)
	}
}

func runWithoutMiseEnv(t *testing.T, script string, args ...string) string {
	t.Helper()
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		sh, err := exec.LookPath("sh")
		if err != nil {
			t.Skipf("sh not available on windows: %v", err)
		}
		cmd = exec.Command(sh, append([]string{script}, args...)...)
	} else {
		cmd = exec.Command(script, args...)
	}
	env := []string{}
	for _, kv := range os.Environ() {
		key := kv
		if i := strings.IndexByte(kv, '='); i > 0 {
			key = kv[:i]
		}
		if strings.HasPrefix(key, "MISE_") || strings.HasPrefix(key, "XDG_") ||
			key == "GH_CONFIG_DIR" || key == "SF_DATA_ROOT" {
			continue
		}
		env = append(env, kv)
	}
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("run wrapper %s: %v\n%s", script, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestWrapperCarriesMiseAndRuleEnvWithoutShellEnv(t *testing.T) {
	m, cfg := newTestManager(t)
	script := "#!/bin/sh\nprintf '%s|%s|%s|%s|%s|%s|%s\\n' \"$MISE_DATA_DIR\" \"$MISE_CONFIG_DIR\" \"$MISE_CACHE_DIR\" \"$XDG_CONFIG_HOME\" \"$GH_CONFIG_DIR\" \"$*\" \"$#\"\n"
	writeFakeShim(t, cfg.MiseShimsDir(), "gh", script)
	if _, err := m.Upsert(Rule{
		ID: "gh", ToolID: "gh", Name: "GitHub CLI", Mode: ModeEnv,
		EnvVar: "GH_CONFIG_DIR", SourceSubdir: "gh/config",
	}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	wrapper := filepath.Join(cfg.BinDir(), "gh")
	got := runWithoutMiseEnv(t, wrapper, "auth", "login")
	want := strings.Join([]string{
		cfg.MiseDataDir(),
		cfg.MiseConfigDir(),
		cfg.MiseCacheDir(),
		cfg.XdgConfigDir(),
		filepath.Join(cfg.SFRoot, "gh", "config"),
		"auth login",
		"2",
	}, "|")
	if got != want {
		t.Fatalf("wrapper env output = %q, want %q", got, want)
	}
}

func TestReconcileMiseDefaultLinksMigrateAndIdempotent(t *testing.T) {
	requireSymlink(t)
	m, cfg := newTestManager(t)
	homeConfig := filepath.Join(cfg.Home, ".config", "mise")
	if err := os.MkdirAll(homeConfig, 0o755); err != nil {
		t.Fatalf("mkdir home mise config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(homeConfig, "config.toml"), []byte("x = 1\n"), 0o644); err != nil {
		t.Fatalf("write existing mise config: %v", err)
	}
	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	cases := []struct{ target, src string }{
		{filepath.Join(cfg.Home, ".config", "mise"), cfg.MiseConfigDir()},
		{filepath.Join(cfg.Home, ".local", "share", "mise"), cfg.MiseDataDir()},
		{filepath.Join(cfg.Home, ".cache", "mise"), cfg.MiseCacheDir()},
	}
	for _, c := range cases {
		info, err := os.Lstat(c.target)
		if err != nil {
			t.Fatalf("lstat %s: %v", c.target, err)
		}
		if info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("%s is not a symlink", c.target)
		}
		dest, err := os.Readlink(c.target)
		if err != nil {
			t.Fatalf("readlink %s: %v", c.target, err)
		}
		if filepath.Clean(dest) != filepath.Clean(c.src) {
			t.Fatalf("%s -> %q, want %q", c.target, dest, c.src)
		}
	}
	b, err := os.ReadFile(filepath.Join(cfg.MiseConfigDir(), "config.toml"))
	if err != nil || string(b) != "x = 1\n" {
		t.Fatalf("migrated config = %q err=%v", b, err)
	}
	before, err := os.Lstat(cases[0].target)
	if err != nil {
		t.Fatalf("lstat before: %v", err)
	}
	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("second reconcile: %v", err)
	}
	after, err := os.Lstat(cases[0].target)
	if err != nil {
		t.Fatalf("lstat after: %v", err)
	}
	if !os.SameFile(before, after) {
		t.Fatal("reconcile replaced an already valid mise default link")
	}
}

func TestEnvRuleAlsoLinksDefaultConfigPath(t *testing.T) {
	requireSymlink(t)
	m, cfg := newTestManager(t)
	if _, err := m.Upsert(Rule{
		ID: "gh", ToolID: "gh", Mode: ModeEnv,
		EnvVar: "GH_CONFIG_DIR", SourceSubdir: "gh/config",
	}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	link := filepath.Join(cfg.Home, ".config", "gh")
	dest, err := os.Readlink(link)
	if err != nil {
		t.Fatalf("readlink %s: %v", link, err)
	}
	want := filepath.Join(cfg.SFRoot, "gh", "config")
	if filepath.Clean(dest) != filepath.Clean(want) {
		t.Fatalf("%s -> %q, want %q", link, dest, want)
	}
	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("second reconcile: %v", err)
	}
}

func TestSyncBinWrappersWithFilterRemovesInactiveWrappers(t *testing.T) {
	m, cfg := newTestManager(t)
	writeFakeShim(t, cfg.MiseShimsDir(), "gh", "#!/bin/sh\necho gh\n")
	writeFakeShim(t, cfg.MiseShimsDir(), "pwsh", "#!/bin/sh\necho pwsh\n")

	// First create both via unfiltered reconcile (simulating legacy state).
	if _, err := m.Reconcile(); err != nil {
		t.Fatalf("initial reconcile: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfg.BinDir(), "pwsh")); err != nil {
		t.Fatalf("expected legacy pwsh wrapper before filtered reconcile: %v", err)
	}

	// Filtered reconcile keeps only active "gh" and removes inactive "pwsh".
	if _, err := m.ReconcileWithBins(map[string]bool{"gh": true}); err != nil {
		t.Fatalf("filtered reconcile: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfg.BinDir(), "gh")); err != nil {
		t.Fatalf("active gh wrapper should remain: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfg.BinDir(), "pwsh")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("inactive pwsh wrapper should be removed, err=%v", err)
	}
}
