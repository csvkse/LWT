// Package registry indexes the skills and prompt files under the .agents root.
package registry

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Skill is one discoverable skill directory.
type Skill struct {
	ID          string `json:"id"`
	Dir         string `json:"dir"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Hash        string `json:"hash"`
	Bytes       int64  `json:"bytes"`
	// Source is "dir" or "symlink"; a broken link is reported by lint.
	Source string `json:"source"`
	// LinkTarget is filled for symlinked skills.
	LinkTarget string `json:"linkTarget,omitempty"`
	// Files counts regular files, so a skill with scripts is visible.
	Files int `json:"files"`
}

// PromptDoc is a top-level markdown document acting as a prompt source.
type PromptDoc struct {
	Path  string `json:"path"`
	Hash  string `json:"hash"`
	Bytes int64  `json:"bytes"`
}

// Snapshot is one scan of the root.
type Snapshot struct {
	Root    string      `json:"root"`
	Skills  []Skill     `json:"skills"`
	Prompts []PromptDoc `json:"prompts"`
	// Missing is set when the root itself is absent.
	Missing bool `json:"missing"`
}

// Errors the caller may want to distinguish.
var ErrRootMissing = errors.New("root missing")

// Scan reads the skills directory and top-level prompts.
//
// Only the skills directory and top-level *.md files are walked: the repository
// also holds archived skills and notes, and indexing those would be both slow
// and misleading.
func Scan(root string) (Snapshot, error) {
	// Slices start non-nil so the JSON contract is always an array, never
	// null: an empty library must look like `[]` to every consumer.
	snap := Snapshot{Root: root, Skills: []Skill{}, Prompts: []PromptDoc{}}
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		snap.Missing = true
		return snap, ErrRootMissing
	}

	skillsDir := filepath.Join(root, "skills")
	entries, err := os.ReadDir(skillsDir)
	if err != nil && !os.IsNotExist(err) {
		return snap, err
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		full := filepath.Join(skillsDir, entry.Name())
		skill := Skill{ID: entry.Name(), Dir: full, Source: "dir"}

		if entry.Type()&fs.ModeSymlink != 0 {
			target, err := os.Readlink(full)
			if err != nil {
				skill.Source = "symlink"
				snap.Skills = append(snap.Skills, skill)
				continue
			}
			skill.Source = "symlink"
			skill.LinkTarget = target
			if _, statErr := os.Stat(full); statErr != nil {
				// Dangling link: keep it so lint can report it.
				snap.Skills = append(snap.Skills, skill)
				continue
			}
		}

		manifest, hash, bytes, files := readSkillManifest(full)
		skill.Name = manifest.name
		skill.Description = manifest.description
		skill.Hash = hash
		skill.Bytes = bytes
		skill.Files = files
		snap.Skills = append(snap.Skills, skill)
	}
	sort.Slice(snap.Skills, func(i, j int) bool {
		return strings.ToLower(snap.Skills[i].ID) < strings.ToLower(snap.Skills[j].ID)
	})

	top, err := os.ReadDir(root)
	if err != nil {
		return snap, err
	}
	for _, entry := range top {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".md") {
			continue
		}
		full := filepath.Join(root, entry.Name())
		raw, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		sum := sha256.Sum256(raw)
		snap.Prompts = append(snap.Prompts, PromptDoc{
			Path:  full,
			Hash:  hex.EncodeToString(sum[:]),
			Bytes: int64(len(raw)),
		})
	}
	sort.Slice(snap.Prompts, func(i, j int) bool { return snap.Prompts[i].Path < snap.Prompts[j].Path })
	return snap, nil
}

type manifest struct {
	name        string
	description string
}

// readSkillManifest parses SKILL.md front matter and hashes the skill contents.
//
// Front matter is read with a deliberately small parser: only `name` and
// `description`, which are all the Platform contract requires.
func readSkillManifest(dir string) (manifest, string, int64, int) {
	var m manifest
	for _, candidate := range []string{"SKILL.md", "skill.md"} {
		path := filepath.Join(dir, candidate)
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		m = parseFrontMatter(raw)
		break
	}

	var total int64
	var files int
	hash := sha256.New()
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil {
			return nil
		}
		total += info.Size()
		files++
		rel, _ := filepath.Rel(dir, path)
		hash.Write([]byte(filepath.ToSlash(rel)))
		hash.Write([]byte{0})
		hash.Write([]byte(info.ModTime().UTC().Format("2006-01-02T15:04:05.000000000Z07:00")))
		return nil
	})
	return m, hex.EncodeToString(hash.Sum(nil)), total, files
}

// parseFrontMatter extracts `name` and `description` from a leading `---` block.
func parseFrontMatter(raw []byte) manifest {
	var m manifest
	text := string(raw)
	// Tolerate a UTF-8 BOM: lint reports it, but parsing should still work.
	text = strings.TrimPrefix(text, "\uFEFF")
	if !strings.HasPrefix(text, "---") {
		return m
	}
	rest := text[3:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return m
	}
	for _, line := range strings.Split(rest[:end], "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		value = strings.Trim(value, `"'`)
		switch strings.TrimSpace(key) {
		case "name":
			m.name = value
		case "description":
			m.description = value
		}
	}
	return m
}
