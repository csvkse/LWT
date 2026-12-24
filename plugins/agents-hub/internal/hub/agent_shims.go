package hub

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// agentShimMarker tags every wrapper this package writes to ~/.local/bin. The
// shim is only ever rewritten or removed when it carries this marker (or is a
// symlink npm itself created), so an operator-provided file is never clobbered.
const agentShimMarker = "# managed by lwt-agents-hub"

// agentShimSpec describes the global wrapper for an npm-installed agent CLI.
// agents-hub is the single owner of ~/.local/bin; CloudCLI publishes its own
// bundled binaries only into its private volume directory.
type agentShimSpec struct {
	bin         string
	packageName string
	envName     string
	configDir   string
	probe       string
}

var agentShimSpecs = []agentShimSpec{
	{
		bin:         "claude",
		packageName: "@anthropic-ai/claude-code",
		envName:     "CLAUDE_CONFIG_DIR",
		configDir:   ".claude",
		probe:       ".claude/settings.json",
	},
	{
		bin:         "codex",
		packageName: "@openai/codex",
		envName:     "CODEX_HOME",
		configDir:   ".codex",
		probe:       ".codex/config.toml",
	},
}

func agentShimSpecFor(id string) (agentShimSpec, bool) {
	for _, spec := range agentShimSpecs {
		if spec.bin == id {
			return spec, true
		}
	}
	return agentShimSpec{}, false
}

// npmGlobalRoots lists candidate node_modules roots where `npm install -g`
// places packages. The container configures npm's prefix to ~/.local; the
// system roots cover stock Alpine/Ubuntu Node images.
func npmGlobalRoots(home string) []string {
	var roots []string
	add := func(dir string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		roots = append(roots, dir)
	}
	if home != "" {
		add(filepath.Join(home, ".local", "lib", "node_modules"))
	}
	for _, env := range []string{"NPM_CONFIG_PREFIX", "npm_config_prefix"} {
		if prefix := strings.TrimSpace(os.Getenv(env)); prefix != "" {
			add(filepath.Join(prefix, "lib", "node_modules"))
		}
	}
	add("/usr/local/lib/node_modules")
	add("/usr/lib/node_modules")
	return roots
}

// packageBinTarget resolves the executable npm's `bin` entry points at inside
// an installed package directory.
func packageBinTarget(pkgDir, binName string) (string, bool) {
	raw, err := os.ReadFile(filepath.Join(pkgDir, "package.json"))
	if err != nil {
		return "", false
	}
	var pkg struct {
		Bin json.RawMessage `json:"bin"`
	}
	if err := json.Unmarshal(raw, &pkg); err != nil || len(pkg.Bin) == 0 {
		return "", false
	}
	var single string
	if err := json.Unmarshal(pkg.Bin, &single); err == nil {
		single = strings.TrimSpace(single)
		if single == "" {
			return "", false
		}
		full := filepath.Join(pkgDir, filepath.FromSlash(single))
		info, statErr := os.Stat(full)
		return full, statErr == nil && !info.IsDir()
	}
	var bins map[string]string
	if err := json.Unmarshal(pkg.Bin, &bins); err != nil {
		return "", false
	}
	rel, ok := bins[binName]
	if !ok {
		for _, candidate := range bins {
			rel = candidate
			ok = true
			break
		}
	}
	if !ok || strings.TrimSpace(rel) == "" {
		return "", false
	}
	full := filepath.Join(pkgDir, filepath.FromSlash(rel))
	info, err := os.Stat(full)
	return full, err == nil && !info.IsDir()
}

// findNpmAgentTarget returns the installed executable for spec, or "" when the
// npm package is not present.
func findNpmAgentTarget(home string, spec agentShimSpec) string {
	for _, root := range npmGlobalRoots(home) {
		pkgDir := filepath.Join(root, filepath.FromSlash(spec.packageName))
		if _, err := os.Stat(pkgDir); err != nil {
			continue
		}
		if target, ok := packageBinTarget(pkgDir, spec.bin); ok {
			return target
		}
	}
	return ""
}

func shSingleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

func resolveNodeForShim() string {
	if node, err := exec.LookPath("node"); err == nil {
		return node
	}
	if info, err := os.Stat("/usr/bin/node"); err == nil && !info.IsDir() {
		return "/usr/bin/node"
	}
	return "node"
}

// renderAgentShim builds the wrapper script. The config-dir fallback mirrors
// CloudCLI's own shim contract: when the caller has no explicit variable and no
// configuration in its HOME, point the agent at the persisted copy inside the
// CloudCLI volume so a terminal `claude`/`codex` authenticates instead of
// failing against the public endpoint.
func renderAgentShim(spec agentShimSpec, target, nodeBin, cloudcliVol string) string {
	var b strings.Builder
	b.WriteString("#!/bin/sh\n")
	b.WriteString(agentShimMarker + "\n")
	if cloudcliVol != "" {
		home := filepath.ToSlash(filepath.Join(cloudcliVol, "home", spec.configDir))
		probe := "${HOME:-/root}/" + spec.probe
		fmt.Fprintf(&b, "if [ -z \"$%s\" ] && [ ! -f \"%s\" ] && [ -d %s ]; then\n", spec.envName, probe, shSingleQuote(home))
		fmt.Fprintf(&b, "  export %s=%s\n", spec.envName, shSingleQuote(home))
		b.WriteString("fi\n")
	}
	if strings.HasSuffix(strings.ToLower(target), ".js") {
		fmt.Fprintf(&b, "exec %s %s \"$@\"\n", shSingleQuote(nodeBin), shSingleQuote(target))
	} else {
		fmt.Fprintf(&b, "exec %s \"$@\"\n", shSingleQuote(target))
	}
	return b.String()
}

// publishAgentShim writes the owned wrapper for spec into ~/.local/bin. It
// replaces an npm-created symlink or a previous marker-bearing wrapper and
// refuses to touch any other regular file. Returns the shim path and whether it
// was written.
func publishAgentShim(home, cloudcliVol string, spec agentShimSpec) (string, bool, error) {
	if home == "" {
		return "", false, errors.New("home directory is unknown")
	}
	target := findNpmAgentTarget(home, spec)
	if target == "" {
		return "", false, nil
	}
	binDir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		return "", false, err
	}
	dest := filepath.Join(binDir, spec.bin)
	if info, err := os.Lstat(dest); err == nil {
		if info.Mode()&os.ModeSymlink == 0 {
			if info.IsDir() {
				return "", false, fmt.Errorf("%s is a directory", dest)
			}
			body, readErr := os.ReadFile(dest)
			if readErr != nil {
				return "", false, readErr
			}
			if !strings.Contains(string(body), agentShimMarker) {
				// Foreign file: leave it alone.
				return "", false, nil
			}
		}
		if err := os.Remove(dest); err != nil {
			return "", false, err
		}
	}
	script := renderAgentShim(spec, target, resolveNodeForShim(), cloudcliVol)
	tmp := fmt.Sprintf("%s.%d.tmp", dest, os.Getpid())
	if err := os.WriteFile(tmp, []byte(script), 0o755); err != nil {
		return "", false, err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		_ = os.Remove(tmp)
		return "", false, err
	}
	if err := os.Rename(tmp, dest); err != nil {
		_ = os.Remove(tmp)
		return "", false, err
	}
	return dest, true, nil
}

// removeOwnedAgentShim deletes a marker-bearing wrapper this package wrote.
func removeOwnedAgentShim(home string, spec agentShimSpec) {
	if home == "" {
		return
	}
	dest := filepath.Join(home, ".local", "bin", spec.bin)
	info, err := os.Lstat(dest)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
		return
	}
	body, err := os.ReadFile(dest)
	if err != nil || !strings.Contains(string(body), agentShimMarker) {
		return
	}
	_ = os.Remove(dest)
}

// syncAgentShims refreshes the owned wrappers for the given agent CLI ids.
// Unknown or non-npm ids are ignored.
func (s *Server) syncAgentShims(ids ...string) {
	home := agentHomeDir()
	vol := s.resolveCloudcliVolume(s.Settings())
	for _, id := range ids {
		spec, ok := agentShimSpecFor(id)
		if !ok {
			continue
		}
		if _, _, err := publishAgentShim(home, vol, spec); err != nil {
			// Best effort: an unwritable home must not fail the agent action.
			continue
		}
	}
}

// ensureAgentShims republishes wrappers for already-installed npm agents, for
// example after a CloudCLI upgrade removed its legacy global shims, plus the
// AITool CLI wrapper pinned to the installed runtime version.
func (s *Server) ensureAgentShims() {
	home := agentHomeDir()
	vol := s.resolveCloudcliVolume(s.Settings())
	for _, spec := range agentShimSpecs {
		if findNpmAgentTarget(home, spec) == "" {
			continue
		}
		_, _, _ = publishAgentShim(home, vol, spec)
	}
	s.publishAitoolShim()
}

// aitoolShimPath is the owned ~/.local/bin wrapper for aitoolcli. It resolves
// the current runtime version at invocation time and pins it for the whole
// call, exporting the persistent data root and disabling auto-start when the
// Hub manages the host; it never writes ~/.local/bin from any other plugin.
func aitoolShimPath(home string) string {
	return filepath.Join(home, ".local", "bin", "aitoolcli")
}

func renderAitoolShim(runtimeRoot, dataRoot, homeDir string) string {
	var b strings.Builder
	b.WriteString("#!/bin/sh\n")
	b.WriteString(agentShimMarker + "\n")
	fmt.Fprintf(&b, "RUNTIME_ROOT=%s\n", shSingleQuote(runtimeRoot))
	fmt.Fprintf(&b, "DATA_ROOT=%s\n", shSingleQuote(dataRoot))
	fmt.Fprintf(&b, "VOLUME_HOME=%s\n", shSingleQuote(homeDir))
	b.WriteString("if [ -z \"$AITOOL_DATA_ROOT\" ]; then export AITOOL_DATA_ROOT=\"$DATA_ROOT\"; fi\n")
	b.WriteString("if [ -z \"$AITOOL_CLI_NO_AUTO_START\" ]; then export AITOOL_CLI_NO_AUTO_START=1; fi\n")
	b.WriteString("if [ -z \"$AITOOL_FILE_ROOT\" ]; then export AITOOL_FILE_ROOT=\"$DATA_ROOT\"; fi\n")
	b.WriteString("if [ -z \"$HOME\" ] || [ ! -f \"$HOME/.aitool/context.json\" ]; then\n")
	b.WriteString("  if [ -f \"$VOLUME_HOME/.aitool/context.json\" ]; then export HOME=\"$VOLUME_HOME\"; fi\n")
	b.WriteString("fi\n")
	b.WriteString("VERSION_DIR=\"$(readlink -f \"$RUNTIME_ROOT/current\" 2>/dev/null || true)\"\n")
	b.WriteString("if [ -z \"$VERSION_DIR\" ] || [ ! -x \"$VERSION_DIR/aitoolcli\" ]; then\n")
	b.WriteString("  echo \"aitoolcli runtime is not installed\" >&2\n  exit 127\n")
	b.WriteString("fi\n")
	b.WriteString("if [ -z \"$AITOOL_SERVICE_HOST_PATH\" ]; then export AITOOL_SERVICE_HOST_PATH=\"$VERSION_DIR/service/AITool.ServiceHost\"; fi\n")
	b.WriteString("exec \"$VERSION_DIR/aitoolcli\" \"$@\"\n")
	return b.String()
}

func (s *Server) publishAitoolShim() {
	home := agentHomeDir()
	if home == "" {
		return
	}
	rt := s.aitoolRuntime()
	if _, manifest, err := rt.resolveCurrent(); err != nil || manifest == nil {
		return
	}
	dest := aitoolShimPath(home)
	_ = os.MkdirAll(filepath.Dir(dest), 0o755)
	if info, err := os.Lstat(dest); err == nil {
		if info.Mode()&os.ModeSymlink == 0 {
			if info.IsDir() {
				return
			}
			body, readErr := os.ReadFile(dest)
			if readErr != nil || !strings.Contains(string(body), agentShimMarker) {
				return
			}
		}
		_ = os.Remove(dest)
	}
	script := renderAitoolShim(rt.root, rt.dataRoot, rt.homeDir)
	tmp := fmt.Sprintf("%s.%d.tmp", dest, os.Getpid())
	if err := os.WriteFile(tmp, []byte(script), 0o755); err != nil {
		return
	}
	_ = os.Chmod(tmp, 0o755)
	_ = os.Rename(tmp, dest)
}

func removeAitoolShim(home string) {
	if home == "" {
		return
	}
	dest := aitoolShimPath(home)
	info, err := os.Lstat(dest)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
		return
	}
	body, err := os.ReadFile(dest)
	if err != nil || !strings.Contains(string(body), agentShimMarker) {
		return
	}
	_ = os.Remove(dest)
}
