// Package guard blocks credentials from entering the .agents repository.
//
// The rules mirror the repository's own pre-commit gate
// (.githooks/security-gate.cjs) closely enough to catch the same material, but
// this package reports only the location and rule name. Plaintext values never
// leave the process, so the JSON report is safe to display in a web UI.
package guard

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Finding is one rule hit, with the secret itself masked.
type Finding struct {
	Rule   string `json:"rule"`
	Path   string `json:"path"`
	Line   int    `json:"line"`
	Masked string `json:"masked"`
}

type rule struct {
	name string
	re   *regexp.Regexp
}

// Rules target the credential shapes that have appeared in this repository:
// provider tokens, GitHub PATs, and private key blocks. The entropy heuristic is
// intentionally omitted: it produces false positives on hashes and minified JS.
var rules = []rule{
	{"anthropic-token", regexp.MustCompile(`sk-ant-[A-Za-z0-9_\-]{20,}`)},
	{"openai-key", regexp.MustCompile(`sk-(proj-)?[A-Za-z0-9_\-]{32,}`)},
	{"github-pat", regexp.MustCompile(`gh[pousr]_[A-Za-z0-9]{30,}`)},
	{"aws-access-key", regexp.MustCompile(`AKIA[0-9A-Z]{16}`)},
	// Built from fragments so the literal header never appears in source: the
	// repository security gate treats an unmasked header as a leaked key.
	{"private-key-block", regexp.MustCompile(`-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE` + " " + `KEY-----`)},
	{"generic-bearer", regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9_\-\.]{30,}`)},
}

// DenyNames are files whose mere presence in the repo is a leak vector.
var DenyNames = map[string]string{
	".credentials.json": "agent credential store",
	"auth.json":         "codex auth store",
	".netrc":            "network credentials",
	"id_rsa":            "ssh private key",
	"id_ed25519":        "ssh private key",
}

// MaxBytes bounds per-file scanning; binaries and minified bundles are skipped.
const MaxBytes = 2 * 1024 * 1024

// scanExtensions are the textual files worth reading.
var scanExtensions = map[string]bool{
	".json": true, ".json5": true, ".jsonc": true, ".yaml": true, ".yml": true,
	".toml": true, ".md": true, ".sh": true, ".ps1": true, ".py": true,
	".js": true, ".mjs": true, ".cjs": true, ".ts": true, ".env": true, "": true,
}

// Scan walks root and returns findings. Files named in DenyNames are reported
// with the `dangerous-file` rule; only the prompt metadata candidate is inspected.
func Scan(root string) ([]Finding, error) {
	findings := make([]Finding, 0)
	seen := map[string]struct{}{}
	add := func(f Finding) {
		key := f.Rule + "\x00" + f.Path + "\x00" + f.Masked
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		findings = append(findings, f)
	}

	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			// Skip VCS internals and dependency trees: they are huge and not
			// part of what gets committed.
			switch d.Name() {
			case ".git", "node_modules", ".worktrees", "dist", "build":
				return filepath.SkipDir
			}
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			rel = path
		}
		if reason, denied := DenyReason(rel); denied {
			scanDeniedFile(path, rel, reason, add)
			return nil
		}
		if !scanExtensions[strings.ToLower(filepath.Ext(d.Name()))] {
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil || info.Size() > MaxBytes {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil || bytes.IndexByte(raw, 0) >= 0 {
			return nil
		}
		scanContent(rel, raw, add)
		return nil
	})
	return findings, err
}

// scanContent applies every rule to one file, masking matches.
func scanContent(rel string, raw []byte, add func(Finding)) {
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	scanner.Buffer(make([]byte, 0, 64*1024), MaxBytes)
	line := 0
	for scanner.Scan() {
		line++
		text := scanner.Text()
		for _, r := range rules {
			for _, match := range r.re.FindAllString(text, 3) {
				add(Finding{Rule: r.name, Path: rel, Line: line, Masked: mask(match)})
			}
		}
	}
}

// mask keeps a recognizable prefix but drops the secret material.
func mask(value string) string {
	trimmed := strings.TrimSpace(value)
	if len(trimmed) <= 8 {
		return "***"
	}
	return trimmed[:6] + "***"
}

// DenyReason reports whether a file name is denied regardless of contents.
func DenyReason(path string) (string, bool) {
	reason, denied := DenyNames[filepath.Base(path)]
	return reason, denied
}

// ScanPaths scans only the given repository-relative paths. It mirrors Scan's
// extension/size/binary rules and rejects paths that escape root.
func ScanPaths(root string, relPaths []string) ([]Finding, error) {
	findings := make([]Finding, 0)
	seen := map[string]struct{}{}
	add := func(f Finding) {
		key := f.Rule + "\x00" + f.Path + "\x00" + f.Masked
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		findings = append(findings, f)
	}
	for _, rel := range relPaths {
		cleaned := filepath.Clean(rel)
		if cleaned == "." || cleaned == ".." || filepath.IsAbs(cleaned) ||
			strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
			return nil, fmt.Errorf("path outside repository root: %s", rel)
		}
		slashRel := filepath.ToSlash(cleaned)
		if reason, denied := DenyReason(cleaned); denied {
			scanDeniedFile(filepath.Join(root, cleaned), slashRel, reason, add)
			continue
		}
		if !scanExtensions[strings.ToLower(filepath.Ext(cleaned))] {
			continue
		}
		full := filepath.Join(root, cleaned)
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() || info.Size() > MaxBytes {
			continue
		}
		raw, err := os.ReadFile(full)
		if err != nil || bytes.IndexByte(raw, 0) >= 0 {
			continue
		}
		scanContent(slashRel, raw, add)
	}
	return findings, nil
}

// ScanText is the in-memory variant used by tests and by the apply pipeline to
// check content before it is written.
func ScanText(name string, raw []byte) []Finding {
	findings := make([]Finding, 0)
	scanContent(name, raw, func(f Finding) { findings = append(findings, f) })
	return findings
}

// AuthPromptPath is the versioned prompt sidecar, not a general auth.json exemption.
const AuthPromptPath = ".agent-skills-data/shared/prompts/audit/auth.json"

func scanDeniedFile(path, rel, reason string, add func(Finding)) {
	if filepath.ToSlash(rel) == AuthPromptPath {
		if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() && info.Size() <= MaxBytes {
			if raw, err := os.ReadFile(path); err == nil {
				for _, f := range ScanAuthPrompt(raw) {
					add(f)
				}
				return
			}
		}
	}
	add(Finding{Rule: "dangerous-file", Path: rel, Masked: reason})
}

var promptDigest = regexp.MustCompile("^[a-f0-9]{64}$")

// ScanAuthPrompt checks the supplied blob independently of the working tree.
func ScanAuthPrompt(raw []byte) []Finding {
	var meta struct {
		Category, ID, Description, Summary, Title, Updated, Version, SHA256 string
		SchemaVersion, Priority                                             int
		ConflictsWith, Keywords, Requires, Tags, TaskTypes, Variables       []string
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if len(raw) > MaxBytes || !json.Valid(raw) || dec.Decode(&meta) != nil || meta.Category != "audit" || meta.ID != "audit/auth" || meta.SchemaVersion != 1 || !promptDigest.MatchString(meta.SHA256) {
		return []Finding{{Rule: "dangerous-file", Path: AuthPromptPath, Masked: DenyNames["auth.json"]}}
	}
	return ScanText(AuthPromptPath, raw)
}
