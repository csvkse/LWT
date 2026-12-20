package ignore

import (
	"os"
	"strings"

	"github.com/moby/patternmatcher"
	"github.com/moby/patternmatcher/ignorefile"
)

// DockerIgnoreMatcher wraps Docker's official moby/patternmatcher engine so
// .dockerignore negation/whitelist semantics (e.g. "*\n!go.mod\n!cmd/**") match Docker exactly.
type DockerIgnoreMatcher struct {
	pm *patternmatcher.PatternMatcher
}

// LoadDockerIgnoreFile loads and compiles a .dockerignore file using moby/patternmatcher.
// Returns (nil, false, nil) if the file does not exist.
func LoadDockerIgnoreFile(path string) (*DockerIgnoreMatcher, bool, error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	defer f.Close()

	patterns, err := ignorefile.ReadAll(f)
	if err != nil {
		return nil, true, err
	}
	if len(patterns) == 0 {
		return &DockerIgnoreMatcher{}, true, nil
	}
	pm, err := patternmatcher.New(patterns)
	if err != nil {
		return nil, true, err
	}
	return &DockerIgnoreMatcher{pm: pm}, true, nil
}

// Matches reports whether relPath is excluded by the compiled .dockerignore rules.
func (d *DockerIgnoreMatcher) Matches(relPath string) bool {
	if d == nil || d.pm == nil {
		return false
	}
	norm, ok := NormalizeRelPath(relPath)
	if !ok || norm == "" {
		return false
	}
	norm = strings.TrimPrefix(norm, "./")
	excluded, err := d.pm.MatchesOrParentMatches(norm)
	if err != nil {
		return false
	}
	return excluded
}
