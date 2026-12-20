package hub

import (
	"os"
	"path/filepath"
	"strings"
)

// resolveSiblingVolume locates a sibling LWT plugin data volume using a single
// precedence order:
//  1. explicit setting (when non-empty)
//  2. platform-projected env var (e.g. LWT_VOLUME_CLOUDCLI)
//  3. LWT_VOLUMES_ROOT/<name> (marks explicitRoot to isolate tests)
//  4. sibling next to s.cfg.VolumeDir or its parent (handles .../state layout)
//  5. /app/data/plugins_data/volumes/<name> only when !explicitRoot
//
// When requireHome is true, a candidate must contain a home/ subdirectory.
func (s *Server) resolveSiblingVolume(name, envKey, explicit string, requireHome bool) string {
	if v := strings.TrimSpace(explicit); v != "" {
		return v
	}
	explicitRoot := false
	var candidates []string
	if envKey != "" {
		if v := strings.TrimSpace(os.Getenv(envKey)); v != "" {
			candidates = append(candidates, v)
			explicitRoot = true
		}
	}
	if root := strings.TrimSpace(os.Getenv("LWT_VOLUMES_ROOT")); root != "" {
		candidates = append(candidates, filepath.Join(root, name))
		explicitRoot = true
	}
	if s != nil && s.cfg.VolumeDir != "" {
		candidates = append(candidates,
			filepath.Join(filepath.Dir(s.cfg.VolumeDir), name),
			filepath.Join(filepath.Dir(filepath.Dir(s.cfg.VolumeDir)), name),
		)
	}
	if !explicitRoot {
		candidates = append(candidates, "/app/data/plugins_data/volumes/"+name)
	}
	for _, candidate := range candidates {
		check := candidate
		if requireHome {
			check = filepath.Join(candidate, "home")
		}
		if info, err := os.Stat(check); err == nil && info.IsDir() {
			return candidate
		}
	}
	return ""
}

// resolveSiblingVolumeHome returns <volume>/home for a sibling plugin volume.
func (s *Server) resolveSiblingVolumeHome(name, envKey string) string {
	vol := s.resolveSiblingVolume(name, envKey, "", true)
	if vol == "" {
		return ""
	}
	return filepath.Join(vol, "home")
}
