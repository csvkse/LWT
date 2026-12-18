// Package config resolves persistent SF data directories, detects host ABI and
// initializes the directory skeleton used by the tool-manager plugin.
package config

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

// DefaultSFRoot is the conventional persistent root shared with the host container.
const DefaultSFRoot = "/data/lwt/sf_data"

// EnvSFRoot overrides DefaultSFRoot when set.
const EnvSFRoot = "LWT_SF_DATA_ROOT"

// Config holds resolved path and host ABI information.
type Config struct {
	SFRoot string
	Home   string
	OS     string
	Arch   string
	Libc   string
}

// Resolve builds a Config from explicit flag value, environment and host defaults.
// Precedence: flagValue > LWT_SF_DATA_ROOT > DefaultSFRoot.
func Resolve(flagValue string) Config {
	root := strings.TrimSpace(flagValue)
	if root == "" {
		root = strings.TrimSpace(os.Getenv(EnvSFRoot))
	}
	if root == "" {
		root = DefaultSFRoot
	}
	root = filepath.Clean(root)
	home := os.Getenv("HOME")
	if home == "" {
		if h, err := os.UserHomeDir(); err == nil {
			home = h
		}
	}
	return Config{
		SFRoot: root,
		Home:   home,
		OS:     runtime.GOOS,
		Arch:   runtime.GOARCH,
		Libc:   detectLibc(runtime.GOOS),
	}
}

func detectLibc(goos string) string {
	if goos != "linux" {
		return "unknown"
	}
	if _, err := os.Stat("/etc/alpine-release"); err == nil {
		return "musl"
	}
	if matches, _ := filepath.Glob("/lib/ld-musl-*.so.1"); len(matches) > 0 {
		return "musl"
	}
	if matches, _ := filepath.Glob("/lib64/ld-linux-*.so.*"); len(matches) > 0 {
		return "glibc"
	}
	if matches, _ := filepath.Glob("/lib/ld-linux-*.so.*"); len(matches) > 0 {
		return "glibc"
	}
	return "glibc"
}

// BinDir stores the mise binary and custom single-binary tools.
func (c Config) BinDir() string { return filepath.Join(c.SFRoot, "bin") }

// MiseDir is the mise root.
func (c Config) MiseDir() string { return filepath.Join(c.SFRoot, "_mise") }

// MiseConfigDir stores mise.toml and config.
func (c Config) MiseConfigDir() string { return filepath.Join(c.MiseDir(), "config") }

// MiseDataDir stores installed tools and data/shims.
func (c Config) MiseDataDir() string { return filepath.Join(c.MiseDir(), "data") }

// MiseShimsDir stores mise shims.
func (c Config) MiseShimsDir() string { return filepath.Join(c.MiseDataDir(), "shims") }

// MiseCacheDir stores mise downloads and cache.
func (c Config) MiseCacheDir() string { return filepath.Join(c.MiseDir(), "cache") }

// XdgConfigDir is the generic XDG config fallback.
func (c Config) XdgConfigDir() string { return filepath.Join(c.SFRoot, "_xdg", "config") }

// XdgDataDir is the generic XDG data fallback.
func (c Config) XdgDataDir() string { return filepath.Join(c.SFRoot, "_xdg", "data") }

// XdgCacheDir is the generic XDG cache fallback.
func (c Config) XdgCacheDir() string { return filepath.Join(c.SFRoot, "_xdg", "cache") }

// EnvShPath is the generated POSIX shell environment script.
func (c Config) EnvShPath() string { return filepath.Join(c.SFRoot, "env.sh") }

// LinksFile is the persisted config link/env rules table.
func (c Config) LinksFile() string { return filepath.Join(c.SFRoot, "links.json") }

// SoftwareConfigDir returns the per-software config directory.
func (c Config) SoftwareConfigDir(software string) string {
	return filepath.Join(c.SFRoot, software, "config")
}

// MiseBinaryPath is the managed mise binary location.
func (c Config) MiseBinaryPath() string { return filepath.Join(c.BinDir(), "mise") }

// Init creates the directory skeleton.
func (c Config) Init() error {
	dirs := []string{
		c.SFRoot,
		c.BinDir(),
		c.MiseConfigDir(),
		c.MiseDataDir(),
		c.MiseShimsDir(),
		c.MiseCacheDir(),
		c.XdgConfigDir(),
		c.XdgDataDir(),
		c.XdgCacheDir(),
		c.SoftwareConfigDir("gh"),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("mkdir %s: %w", dir, err)
		}
	}
	return nil
}

// BaseEnv returns the core environment exports managed by tool-manager.
func (c Config) BaseEnv() map[string]string {
	return map[string]string{
		"MISE_DATA_DIR":   c.MiseDataDir(),
		"MISE_CONFIG_DIR": c.MiseConfigDir(),
		"MISE_CACHE_DIR":  c.MiseCacheDir(),
		"XDG_CONFIG_HOME": c.XdgConfigDir(),
		"XDG_DATA_HOME":   c.XdgDataDir(),
		"XDG_CACHE_HOME":  c.XdgCacheDir(),
		"GH_CONFIG_DIR":   c.SoftwareConfigDir("gh"),
	}
}

// ProcessEnv merges BaseEnv into a copy of the current process environment,
// prepending the managed bin and shims directories to PATH.
func (c Config) ProcessEnv(extra map[string]string) []string {
	merged := map[string]string{}
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i > 0 {
			merged[kv[:i]] = kv[i+1:]
		}
	}
	for k, v := range c.BaseEnv() {
		merged[k] = v
	}
	for k, v := range extra {
		merged[k] = v
	}
	pathPrefix := c.BinDir() + string(os.PathListSeparator) + c.MiseShimsDir()
	if old := merged["PATH"]; old != "" {
		merged["PATH"] = pathPrefix + string(os.PathListSeparator) + old
	} else {
		merged["PATH"] = pathPrefix
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+merged[k])
	}
	return out
}

// ShellQuote single-quotes a value for POSIX shells.
func ShellQuote(v string) string {
	return "'" + strings.ReplaceAll(v, "'", `'\''`) + "'"
}

// RenderEnvSh builds env.sh content from base exports, extra exports and PATH prefixes.
// Exports are sorted deterministically; env.sh is idempotent for identical inputs.
func (c Config) RenderEnvSh(extra map[string]string) string {
	exports := c.BaseEnv()
	for k, v := range extra {
		if k == "" || k == "PATH" {
			continue
		}
		exports[k] = v
	}
	keys := make([]string, 0, len(exports))
	for k := range exports {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var b strings.Builder
	b.WriteString("# Generated by tool-manager. Do not edit manually.\n")
	b.WriteString("export SF_DATA_ROOT=" + ShellQuote(c.SFRoot) + "\n")
	b.WriteString("export PATH=" + ShellQuote(c.BinDir()+":"+c.MiseShimsDir()) + ":\"$PATH\"\n")
	for _, k := range keys {
		b.WriteString("export " + k + "=" + ShellQuote(exports[k]) + "\n")
	}
	return b.String()
}

// WriteFileAtomic writes content to path via a temp file in the same directory.
func WriteFileAtomic(path string, content []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
