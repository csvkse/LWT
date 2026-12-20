package ignore

import (
	"bufio"
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// DefaultSensitivePatterns are hard-denied from syncing unless AllowEnvFiles is opted in for .env*.
var DefaultSensitivePatterns = []string{
	"*.pem",
	"*.key",
	"*.pfx",
	"*.p12",
	"id_rsa",
	"id_rsa.*",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
	"id_ed25519.*",
	"env/.env*",
	".env",
	".env.*",
}

// DefaultDirectTarExcludes are always excluded in opt-in non-Git direct_tar mode to prevent
// uploading local build outputs, dependency trees, or VCS internals.
var DefaultDirectTarExcludes = []string{
	".git",
	".git/",
	"node_modules/",
	"bin/",
	"obj/",
	"dist/",
	"target/",
	"__pycache__/",
	".venv/",
	"venv/",
	".pytest_cache/",
	".mypy_cache/",
	".cache/",
	"artifacts/",
	"*.tar.gz",
}

// HardProtectedRoots cannot be used as a source directory.
var HardProtectedRoots = []string{
	"/", "/proc", "/sys", "/dev", "/boot", "/etc", "/usr", "/lib", "/bin", "/sbin",
	"/app/data/plugins",
}

// NormalizeRelPath validates and normalizes a relative path, rejecting traversal.
func NormalizeRelPath(p string) (string, bool) {
	if p == "" {
		return "", true
	}
	norm := strings.ReplaceAll(p, "\\", "/")
	norm = strings.TrimPrefix(norm, "./")
	norm = strings.Trim(norm, "/")
	if norm == "" {
		return "", true
	}
	if strings.HasPrefix(p, "/") || strings.ContainsRune(p, 0) {
		return "", false
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." || seg == "." {
			return "", false
		}
	}
	return norm, true
}

// IsProtectedSourceDir checks whether root is a forbidden system directory.
func IsProtectedSourceDir(root string) bool {
	abs, err := filepath.Abs(root)
	if err != nil {
		return true
	}
	clean := filepath.ToSlash(filepath.Clean(abs))
	for _, p := range HardProtectedRoots {
		if clean == p {
			return true
		}
		if p == "/app/data/plugins" && strings.HasPrefix(clean, p+"/") {
			return true
		}
	}
	return false
}

// Rule mirrors GitignoreRuleSet.cs semantics (last-match-wins, parent-dir exclusion sticks).
type Rule struct {
	Raw      string
	BaseDir  string
	Negated  bool
	DirOnly  bool
	Anchored bool
	re       *regexp.Regexp
}

// RuleSet evaluates ordered gitignore-style patterns.
type RuleSet struct {
	rules []Rule
}

// ParseRuleSet parses lines from .gitignore / .lwtbuildignore / custom excludes.
func ParseRuleSet(lines []string, baseDir string) *RuleSet {
	rs := &RuleSet{}
	for _, raw := range lines {
		rs.AddLine(raw, baseDir)
	}
	return rs
}

// LoadRuleFile loads a gitignore-style file if it exists.
func LoadRuleFile(path, baseDir string) (*RuleSet, error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return &RuleSet{}, nil
		}
		return nil, err
	}
	defer f.Close()
	var lines []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		lines = append(lines, sc.Text())
	}
	return ParseRuleSet(lines, baseDir), sc.Err()
}

// Append combines rules from another RuleSet in order.
func (rs *RuleSet) Append(other *RuleSet) {
	if other == nil {
		return
	}
	rs.rules = append(rs.rules, other.rules...)
}

// AddLine parses a single gitignore pattern line.
func (rs *RuleSet) AddLine(raw, baseDir string) {
	line := strings.TrimRight(raw, "\r\n")
	if line == "" || strings.HasPrefix(line, "#") {
		return
	}
	negated := false
	if strings.HasPrefix(line, "!") {
		negated = true
		line = line[1:]
	}
	line = strings.TrimPrefix(line, `\#`)
	line = strings.TrimPrefix(line, `\!`)
	if line == "" {
		return
	}

	dirOnly := false
	if strings.HasSuffix(line, "/") {
		dirOnly = true
		line = strings.TrimSuffix(line, "/")
	}
	anchored := false
	if strings.HasPrefix(line, "/") {
		anchored = true
		line = strings.TrimPrefix(line, "/")
	} else if strings.Contains(line, "/") {
		anchored = true
	}

	pat := globToRegex(line, anchored)
	re, err := regexp.Compile(pat)
	if err != nil {
		return
	}
	baseDir = strings.Trim(strings.ReplaceAll(baseDir, "\\", "/"), "/")
	rs.rules = append(rs.rules, Rule{
		Raw:      raw,
		BaseDir:  baseDir,
		Negated:  negated,
		DirOnly:  dirOnly,
		Anchored: anchored,
		re:       re,
	})
}

func globToRegex(glob string, anchored bool) string {
	var b strings.Builder
	if anchored {
		b.WriteString("^")
	} else {
		b.WriteString("(^|/)")
	}
	n := len(glob)
	for i := 0; i < n; i++ {
		c := glob[i]
		switch c {
		case '*':
			if i+1 < n && glob[i+1] == '*' {
				if i+2 < n && glob[i+2] == '/' {
					b.WriteString("(?:.*/)?")
					i += 2
				} else {
					b.WriteString(".*")
					i++
				}
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '.', '+', '(', ')', '|', '^', '$', '{', '}', '\\':
			b.WriteByte('\\')
			b.WriteByte(c)
		case '[':
			end := strings.IndexByte(glob[i:], ']')
			if end > 1 {
				b.WriteString(glob[i : i+end+1])
				i += end
			} else {
				b.WriteString(`\[`)
			}
		default:
			b.WriteByte(c)
		}
	}
	b.WriteString("$")
	return b.String()
}

// Match checks full path hierarchy (parent exclusion prevents child re-inclusion).
func (rs *RuleSet) Match(relPath string, isDir bool) (bool, string) {
	if rs == nil || len(rs.rules) == 0 {
		return false, ""
	}
	norm, ok := NormalizeRelPath(relPath)
	if !ok || norm == "" {
		return false, ""
	}
	segs := strings.Split(norm, "/")
	lastExcluded := false
	lastRule := ""
	for d := 1; d <= len(segs); d++ {
		sub := strings.Join(segs[:d], "/")
		subIsDir := d < len(segs) || isDir
		ex, rule := rs.matchSelf(sub, subIsDir)
		if d == len(segs) {
			lastExcluded = ex
			lastRule = rule
		}
		if ex {
			return true, rule
		}
	}
	return lastExcluded, lastRule
}

func (rs *RuleSet) matchSelf(norm string, isDir bool) (bool, string) {
	excluded := false
	matched := ""
	for _, r := range rs.rules {
		target := norm
		if r.BaseDir != "" {
			prefix := r.BaseDir + "/"
			if !strings.HasPrefix(norm, prefix) {
				continue
			}
			target = strings.TrimPrefix(norm, prefix)
		}
		if r.DirOnly && !isDir {
			continue
		}
		if r.re.MatchString(target) {
			excluded = !r.Negated
			matched = r.Raw
		}
	}
	return excluded, matched
}

// IsSensitivePath checks whether a relative path hits the hard-deny secret list.
func IsSensitivePath(relPath string, allowEnvFiles bool) (bool, string) {
	norm, ok := NormalizeRelPath(relPath)
	if !ok || norm == "" {
		return false, ""
	}
	base := filepath.Base(norm)
	for _, pat := range DefaultSensitivePatterns {
		if allowEnvFiles && (pat == ".env" || pat == ".env.*" || pat == "env/.env*") {
			// Keep .env.example always allowed, allow .env* when opted in.
			continue
		}
		// Never block template/example env files.
		if strings.HasSuffix(base, ".example") || strings.HasSuffix(base, ".sample") || strings.HasSuffix(base, ".template") {
			continue
		}
		if strings.Contains(pat, "/") {
			if ok, _ := filepath.Match(pat, norm); ok {
				return true, pat
			}
		} else {
			if ok, _ := filepath.Match(pat, base); ok {
				return true, pat
			}
		}
	}
	return false, ""
}

// GitListFiles returns tracked + untracked non-ignored files using native git semantics.
// Returns (files, isGitRepo, err).
func GitListFiles(ctx context.Context, dir string) ([]string, bool, error) {
	check := exec.CommandContext(ctx, "git", "-C", dir, "rev-parse", "--is-inside-work-tree")
	out, err := check.Output()
	if err != nil || strings.TrimSpace(string(out)) != "true" {
		return nil, false, nil
	}
	cmd := exec.CommandContext(ctx, "git", "-C", dir, "ls-files", "-co", "--exclude-standard", "-z")
	data, err := cmd.Output()
	if err != nil {
		return nil, true, err
	}
	raw := bytes.Split(data, []byte{0})
	files := make([]string, 0, len(raw))
	for _, item := range raw {
		if len(item) == 0 {
			continue
		}
		s, ok := NormalizeRelPath(string(item))
		if ok && s != "" {
			files = append(files, s)
		}
	}
	return files, true, nil
}

// GitMetadata retrieves short commit hash, branch, and dirty status when inside a git repo.
func GitMetadata(ctx context.Context, dir string) (commit, branch string, dirty bool) {
	if out, err := exec.CommandContext(ctx, "git", "-C", dir, "rev-parse", "--short", "HEAD").Output(); err == nil {
		commit = strings.TrimSpace(string(out))
	}
	if out, err := exec.CommandContext(ctx, "git", "-C", dir, "rev-parse", "--abbrev-ref", "HEAD").Output(); err == nil {
		branch = strings.TrimSpace(string(out))
	}
	if out, err := exec.CommandContext(ctx, "git", "-C", dir, "status", "--porcelain").Output(); err == nil {
		dirty = len(bytes.TrimSpace(out)) > 0
	}
	return commit, branch, dirty
}
