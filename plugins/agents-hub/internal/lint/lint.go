// Package lint checks skills and prompt files for the defects that actually
// broke tools in practice: UTF-8 BOM, missing front-matter fields, names that
// disagree with their directory, case-only duplicates and dangling links.
package lint

import (
	"os"
	"path/filepath"
	"strings"

	"linuxwebtool.local/agents-hub/internal/registry"
)

// Severity orders findings by how likely they are to break a tool.
type Severity string

const (
	SeverityError Severity = "error"
	SeverityWarn  Severity = "warn"
	SeverityInfo  Severity = "info"
)

// Issue is one finding.
type Issue struct {
	Code     string   `json:"code"`
	Severity Severity `json:"severity"`
	Skill    string   `json:"skill"`
	Path     string   `json:"path"`
	Detail   string   `json:"detail"`
}

func (i Issue) key() string { return i.Code + "\x00" + i.Path + "\x00" + i.Detail }

// Rules applied to a scanned snapshot.
const (
	CodeBOM              = "SKILL_BOM"
	CodeMissingName      = "SKILL_NAME_MISSING"
	CodeMissingDesc      = "SKILL_DESC_MISSING"
	CodeNameMismatch     = "SKILL_NAME_MISMATCH"
	CodeCaseDuplicate    = "SKILL_CASE_DUPLICATE"
	CodeBrokenLink       = "SKILL_BROKEN_LINK"
	CodeNoManifest       = "SKILL_MANIFEST_MISSING"
	CodeBothManifests    = "SKILL_MANIFEST_AMBIGUOUS"
	CodeNonPortableName  = "SKILL_NAME_NON_PORTABLE"
	CodePromptDivergence = "PROMPT_DIVERGENCE"
)

// Analyze runs every rule over the snapshot. `promptHashes` maps a prompt path
// to its content hash so divergence between generated copies is detectable.
func Analyze(snap registry.Snapshot) []Issue {
	issues := make([]Issue, 0)
	seen := map[string]struct{}{}
	add := func(i Issue) {
		if _, ok := seen[i.key()]; ok {
			return
		}
		seen[i.key()] = struct{}{}
		issues = append(issues, i)
	}

	// Case-insensitive collision map for directory ids.
	byFolded := map[string][]string{}
	for _, skill := range snap.Skills {
		byFolded[strings.ToLower(skill.ID)] = append(byFolded[strings.ToLower(skill.ID)], skill.ID)
	}
	for folded, ids := range byFolded {
		if len(ids) < 2 {
			continue
		}
		for _, id := range ids {
			add(Issue{
				Code: CodeCaseDuplicate, Severity: SeverityError, Skill: id,
				Path:   filepath.Join(snap.Root, "skills", id),
				Detail: "directory collides case-insensitively with " + strings.Join(otherThan(ids, id), ", ") + " (" + folded + ")",
			})
		}
	}

	for _, skill := range snap.Skills {
		if skill.Source == "symlink" && skill.LinkTarget != "" {
			if _, err := os.Stat(skill.Dir); err != nil {
				add(Issue{
					Code: CodeBrokenLink, Severity: SeverityError, Skill: skill.ID,
					Path: skill.Dir, Detail: "symlink target is unreachable: " + skill.LinkTarget,
				})
				continue
			}
		}

		upper, lower := filepath.Join(skill.Dir, "SKILL.md"), filepath.Join(skill.Dir, "skill.md")
		hasUpper, hasLower := exists(upper), exists(lower)

		// The directory-name checks do not depend on a manifest, so they run
		// regardless of whether one is present.
		if skill.ID != strings.ToLower(skill.ID) {
			add(Issue{
				Code: CodeNonPortableName, Severity: SeverityWarn, Skill: skill.ID,
				Path: skill.Dir, Detail: "directory name is not lowercase; case-insensitive filesystems collide",
			})
		}
		if skill.Name != "" && skill.Name != skill.ID {
			severity := SeverityWarn
			if strings.EqualFold(skill.Name, skill.ID) {
				severity = SeverityInfo
			}
			add(Issue{
				Code: CodeNameMismatch, Severity: severity, Skill: skill.ID,
				Path:   manifestPath(skill.Dir, hasUpper),
				Detail: "name `" + skill.Name + "` differs from directory `" + skill.ID + "`",
			})
		}

		switch {
		case !hasUpper && !hasLower:
			add(Issue{
				Code: CodeNoManifest, Severity: SeverityError, Skill: skill.ID,
				Path: skill.Dir, Detail: "no SKILL.md found",
			})
			continue
		case hasUpper && hasLower:
			add(Issue{
				Code: CodeBothManifests, Severity: SeverityWarn, Skill: skill.ID,
				Path: skill.Dir, Detail: "both SKILL.md and skill.md exist; agents may pick either",
			})
		}

		manifest := manifestPath(skill.Dir, hasUpper)
		if raw, err := os.ReadFile(manifest); err == nil {
			if len(raw) >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
				add(Issue{
					Code: CodeBOM, Severity: SeverityWarn, Skill: skill.ID,
					Path: manifest, Detail: "file starts with a UTF-8 BOM; front matter parsers may miss it",
				})
			}
		}

		if skill.Name == "" {
			add(Issue{
				Code: CodeMissingName, Severity: SeverityError, Skill: skill.ID,
				Path: manifest, Detail: "front matter has no `name`",
			})
		}
		if skill.Description == "" {
			add(Issue{
				Code: CodeMissingDesc, Severity: SeverityWarn, Skill: skill.ID,
				Path: manifest, Detail: "front matter has no `description`",
			})
		}
	}

	return issues
}

// manifestPath picks the manifest the skill would be loaded from.
func manifestPath(dir string, hasUpper bool) string {
	if hasUpper {
		return filepath.Join(dir, "SKILL.md")
	}
	return filepath.Join(dir, "skill.md")
}

// Divergence compares generated prompt copies against the master and reports
// each pair that differs. Both paths must exist.
func Divergence(master string, masterHash string, copies map[string]string, hashOf func(string) (string, error)) []Issue {
	var issues []Issue
	for path, hash := range copies {
		if path == "" || hash == "" {
			continue
		}
		if hash == masterHash {
			continue
		}
		actual, err := hashOf(path)
		if err != nil {
			continue
		}
		if actual == masterHash {
			continue
		}
		issues = append(issues, Issue{
			Code: CodePromptDivergence, Severity: SeverityError, Skill: "",
			Path:   path,
			Detail: "differs from master " + master,
		})
	}
	return issues
}

func exists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func otherThan(ids []string, keep string) []string {
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if id != keep {
			out = append(out, id)
		}
	}
	return out
}
