package hub

import (
	"os"
	"path/filepath"
	"strings"

	"linuxwebtool.local/agents-hub/internal/guard"
	"linuxwebtool.local/agents-hub/internal/store"
)

// allowedRoots are the only directories the hub may write into. `~/.agents`
// itself is added dynamically from settings.
func (s *Server) allowedRoots(cfg store.Settings) []string {
	roots := []string{
		"/root/.claude",
		"/root/.codex",
		"/root/.config/opencode",
	}
	// Built-in gemini/agy/cmdc skill target parents stay writable even when an older
	// settings file predates those entries.
	defaults := store.DefaultSettings(cfg.Root).Targets
	for _, agent := range []string{"gemini", "agy", "cmdc"} {
		if target := defaults[agent]; target != "" {
			roots = append(roots, filepath.Dir(target))
		}
	}
	// Isolated plugin homes derived from LWT_VOLUMES_ROOT / LWT_VOLUME_* so
	// per-workbench skill targets can be materialised without manual settings.
	roots = append(roots, isolatedHomeCandidates()...)
	if cfg.Root != "" {
		roots = append(roots, cfg.Root)
	}
	if cfg.CloudcliVolume != "" {
		roots = append(roots, cfg.CloudcliVolume)
	}
	for _, target := range cfg.PromptSources {
		if target != "" {
			roots = append(roots, filepath.Dir(target))
		}
	}
	for _, target := range cfg.Targets {
		if target != "" {
			roots = append(roots, filepath.Dir(target))
		}
	}
	return roots
}

// underAllowedRoot reports whether path resolves inside one of the configured
// roots. Symlinks are resolved first so a link cannot smuggle a write outside.
func (s *Server) underAllowedRoot(path string, cfg store.Settings) bool {
	clean := filepath.Clean(path)
	resolved := clean
	if real, err := filepath.EvalSymlinks(clean); err == nil {
		resolved = real
	} else if real, err := filepath.EvalSymlinks(filepath.Dir(clean)); err == nil {
		// The file may not exist yet; resolve its directory instead.
		resolved = filepath.Join(real, filepath.Base(clean))
	}
	for _, root := range s.allowedRoots(cfg) {
		rootClean := filepath.Clean(root)
		if resolved == rootClean || strings.HasPrefix(resolved, rootClean+string(os.PathSeparator)) {
			return true
		}
	}
	return false
}

// denyName reports whether the file name is one the hub must never write.
func denyName(path string) (string, bool) {
	reason, denied := guard.DenyNames[filepath.Base(path)]
	return reason, denied
}

// writeMode keeps existing permissions, defaulting to 0644 for new files.
func writeMode(path string) os.FileMode {
	if info, err := os.Stat(path); err == nil {
		return info.Mode().Perm()
	}
	return 0o644
}
