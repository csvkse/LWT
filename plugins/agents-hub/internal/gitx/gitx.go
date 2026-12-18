// Package gitx wraps the small subset of git the hub needs.
//
// The production image has no git, but the host does, and the container runs
// privileged with the host namespace reachable at /proc/1/root. Resolution order
// is therefore: PATH, then the host binary. Every call is read-only unless the
// caller explicitly asks for a mutation.
package gitx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// ErrUnavailable means no git binary could be found.
var ErrUnavailable = errors.New("git binary not found")

// Client runs git against one repository.
type Client struct {
	Bin string
	Dir string
}

// New resolves a git binary and returns a client for dir.
func New(dir string) (*Client, error) {
	bin, err := findGit()
	if err != nil {
		return nil, err
	}
	return &Client{Bin: bin, Dir: dir}, nil
}

// findGit prefers PATH, then the host mount visible from the privileged
// container. Every candidate is validated by running `--version` because a
// glibc-linked host binary copied into an Alpine (musl) container exists on
// disk but cannot execute.
func findGit() (string, error) {
	return findGitDetailed()
}

// findGitDetailed reports which candidates were tried and why each failed.
func findGitDetailed() (string, error) {
	candidates := []string{"git"}
	if _, err := os.Stat("/proc/1/root"); err == nil {
		candidates = append(candidates,
			"/proc/1/root/usr/bin/git",
			"/proc/1/root/usr/local/bin/git",
			"/proc/1/root/bin/git",
		)
	}

	reasons := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		if _, err := exec.LookPath(candidate); err != nil {
			reasons = append(reasons, candidate+": not found")
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		out, err := exec.CommandContext(ctx, candidate, "--version").CombinedOutput()
		cancel()
		if err == nil {
			return candidate, nil
		}
		// The usual reason is an ABI mismatch: a glibc host binary inside a
		// musl image cannot run, and the message says so.
		detail := strings.TrimSpace(string(out))
		if detail == "" {
			detail = err.Error()
		}
		reasons = append(reasons, candidate+": "+firstLine(detail))
	}
	return "", fmt.Errorf("%w (tried %s)", ErrUnavailable, strings.Join(reasons, "; "))
}

// firstLine keeps diagnostics compact for the status payload.
func firstLine(value string) string {
	if idx := strings.IndexByte(value, '\n'); idx >= 0 {
		return value[:idx]
	}
	return value
}

// sanitize patterns strip credentials that git or a remote helper may echo in
// stderr (URL userinfo, provider tokens, Bearer headers, password/token pairs).
var (
	sanitizeURLUser = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.\-]*://)([^/\s@]+)@`)
	sanitizeToken   = regexp.MustCompile(`(?:sk-(?:ant-|proj-)?|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA)[A-Za-z0-9_\-]{8,}`)
	sanitizeBearer  = regexp.MustCompile(`(?i)(bearer\s+)[A-Za-z0-9_\-\.=]{12,}`)
	sanitizePair    = regexp.MustCompile(`(?i)((?:password|passwd|passphrase|token|secret|authorization|api[_-]?key|access[_-]?key)\s*[=:]\s*)(\S+)`)
)

// Sanitize masks credential material in git output before it is returned to a
// caller or written to the audit log.
func Sanitize(text string) string {
	if text == "" {
		return text
	}
	out := sanitizeURLUser.ReplaceAllString(text, "${1}***@")
	out = sanitizeToken.ReplaceAllString(out, "***")
	out = sanitizeBearer.ReplaceAllString(out, "${1}***")
	out = sanitizePair.ReplaceAllString(out, "${1}***")
	return out
}

// CommandError carries stderr so the caller can report the real reason.
type CommandError struct {
	Args   []string
	Stderr string
	Err    error
}

func (e *CommandError) Error() string {
	msg := strings.TrimSpace(Sanitize(e.Stderr))
	if msg == "" {
		msg = Sanitize(e.Err.Error())
	}
	return fmt.Sprintf("git %s: %s", strings.Join(e.Args, " "), msg)
}

func (e *CommandError) Unwrap() error { return e.Err }

// gitEnv builds a non-interactive environment: no terminal prompt, no askpass
// popup, and SSH batched in non-interactive mode unless the operator already
// configured GIT_SSH_COMMAND.
func gitEnv() []string {
	env := os.Environ()
	overrides := map[string]string{
		"GIT_TERMINAL_PROMPT": "0",
		"GIT_ASKPASS":         "/bin/true",
	}
	hasSSH := false
	for _, kv := range env {
		if strings.HasPrefix(kv, "GIT_SSH_COMMAND=") {
			hasSSH = true
			break
		}
	}
	if !hasSSH {
		overrides["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes -o ConnectTimeout=15"
	}
	out := make([]string, 0, len(env)+len(overrides))
	for _, kv := range env {
		key := kv
		if i := strings.IndexByte(kv, '='); i >= 0 {
			key = kv[:i]
		}
		if _, replaced := overrides[key]; replaced {
			continue
		}
		out = append(out, kv)
	}
	for key, value := range overrides {
		out = append(out, key+"="+value)
	}
	return out
}

func (c *Client) run(ctx context.Context, timeout time.Duration, args ...string) (string, error) {
	if c == nil || c.Bin == "" {
		return "", ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, c.Bin, args...)
	cmd.Dir = c.Dir
	// Never prompt: the hub has no terminal and must not hang on a password.
	cmd.Env = gitEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return stdout.String(), &CommandError{Args: args, Stderr: Sanitize(stderr.String()), Err: err}
	}
	return stdout.String(), nil
}

// Run executes an arbitrary git command with a timeout and sanitized errors.
func (c *Client) Run(ctx context.Context, timeout time.Duration, args ...string) (string, error) {
	return c.run(ctx, timeout, args...)
}

// Status is the subset of repository state the UI shows.
type Status struct {
	Available bool   `json:"available"`
	Binary    string `json:"binary,omitempty"`
	Branch    string `json:"branch,omitempty"`
	Head      string `json:"head,omitempty"`
	Dirty     int    `json:"dirty"`
	Ahead     int    `json:"ahead"`
	Behind    int    `json:"behind"`
	Error     string `json:"error,omitempty"`
}

// Status collects branch, head and dirty counts. A repository that is not a git
// checkout returns Available=false rather than an error: the rest of the hub
// still works without version control.
func (c *Client) Status(ctx context.Context) Status {
	if c == nil || c.Bin == "" {
		return Status{Available: false, Error: ErrUnavailable.Error()}
	}
	st := Status{Available: true, Binary: c.Bin}

	// A directory reached through /proc/<pid>/root resolves across a mount
	// namespace; git has no stable working directory there and fails with
	// "Unable to read current working directory". Report the cause instead of a
	// bare exit status, since the fix is a real bind mount.
	if strings.HasPrefix(filepath.Clean(c.Dir), "/proc/") {
		st.Available = false
		st.Error = "root is under /proc, which git cannot use as a working directory; mount .agents into the container (for example /data/lwt/.agents) and set the root there"
		return st
	}

	out, err := c.run(ctx, 10*time.Second, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		st.Available = false
		st.Error = Sanitize(err.Error())
		return st
	}
	st.Branch = strings.TrimSpace(out)

	if head, err := c.run(ctx, 10*time.Second, "rev-parse", "--short", "HEAD"); err == nil {
		st.Head = strings.TrimSpace(head)
	}
	if porcelain, err := c.run(ctx, 20*time.Second, "status", "--porcelain"); err == nil {
		for _, line := range strings.Split(porcelain, "\n") {
			if strings.TrimSpace(line) != "" {
				st.Dirty++
			}
		}
	}
	if counts, err := c.run(ctx, 15*time.Second, "rev-list", "--left-right", "--count", "HEAD...@{u}"); err == nil {
		fields := strings.Fields(counts)
		if len(fields) == 2 {
			st.Ahead, _ = strconv.Atoi(fields[0])
			st.Behind, _ = strconv.Atoi(fields[1])
		}
	}
	return st
}

// Branch returns the current short branch name, or "HEAD" when detached.
func (c *Client) Branch(ctx context.Context) (string, error) {
	out, err := c.run(ctx, 10*time.Second, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// RevParse resolves ref to a full object id.
func (c *Client) RevParse(ctx context.Context, ref string) (string, error) {
	out, err := c.run(ctx, 15*time.Second, "rev-parse", "--verify", ref)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// Upstream returns the configured upstream tracking ref, e.g. origin/main.
func (c *Client) Upstream(ctx context.Context) (string, error) {
	out, err := c.run(ctx, 15*time.Second, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// AheadBehind returns ahead/behind counts for the given symmetric range.
func (c *Client) AheadBehind(ctx context.Context, spec string) (int, int, error) {
	out, err := c.run(ctx, 15*time.Second, "rev-list", "--left-right", "--count", spec)
	if err != nil {
		return 0, 0, err
	}
	fields := strings.Fields(out)
	if len(fields) != 2 {
		return 0, 0, fmt.Errorf("unexpected rev-list output: %q", strings.TrimSpace(out))
	}
	ahead, _ := strconv.Atoi(fields[0])
	behind, _ := strconv.Atoi(fields[1])
	return ahead, behind, nil
}

// IsAncestor reports whether ancestor is reachable from descendant.
func (c *Client) IsAncestor(ctx context.Context, ancestor, descendant string) (bool, error) {
	_, err := c.run(ctx, 30*time.Second, "merge-base", "--is-ancestor", ancestor, descendant)
	if err == nil {
		return true, nil
	}
	var ce *CommandError
	if errors.As(err, &ce) {
		var ee *exec.ExitError
		if errors.As(ce.Err, &ee) && ee.ExitCode() == 1 {
			return false, nil
		}
	}
	return false, err
}

// Fetch updates remote-tracking refs without touching the working tree.
func (c *Client) Fetch(ctx context.Context) error {
	_, err := c.run(ctx, 3*time.Minute, "fetch", "--prune")
	return err
}

// LogRange lists commits in spec newest first, one line each.
func (c *Client) LogRange(ctx context.Context, spec string, limit int) ([]string, error) {
	if limit <= 0 {
		limit = 100
	}
	out, err := c.run(ctx, 30*time.Second, "log", "--oneline", "--no-color", "-n", strconv.Itoa(limit), spec)
	if err != nil {
		return nil, err
	}
	lines := make([]string, 0)
	for _, line := range strings.Split(out, "\n") {
		if strings.TrimSpace(line) != "" {
			lines = append(lines, strings.TrimSpace(line))
		}
	}
	return lines, nil
}

// DiffStat returns the human-readable diffstat for a revision range.
func (c *Client) DiffStat(ctx context.Context, spec string) (string, error) {
	out, err := c.run(ctx, 30*time.Second, "diff", "--stat", "--no-color", "--no-ext-diff", spec)
	if err != nil {
		return "", err
	}
	return strings.TrimRight(out, "\n"), nil
}

// ChangedFiles lists paths changed in a revision range (renames split).
func (c *Client) ChangedFiles(ctx context.Context, spec string) ([]string, error) {
	out, err := c.run(ctx, 30*time.Second, "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", spec)
	if err != nil {
		return nil, err
	}
	return splitNUL(out), nil
}

// StatusV2 returns the machine-readable porcelain v2 status with NUL
// terminators and all untracked files listed.
func (c *Client) StatusV2(ctx context.Context) (string, error) {
	return c.run(ctx, 30*time.Second, "status", "--porcelain=v2", "-z", "--untracked-files=all")
}

// StagedFiles lists paths that differ between HEAD and the index.
func (c *Client) StagedFiles(ctx context.Context) ([]string, error) {
	out, err := c.run(ctx, 30*time.Second, "diff", "--cached", "--name-only", "-z", "--no-renames")
	if err != nil {
		return nil, err
	}
	return splitNUL(out), nil
}

// ShowStaged returns the index blob for path.
func (c *Client) ShowStaged(ctx context.Context, path string) ([]byte, error) {
	out, err := c.run(ctx, 30*time.Second, "show", ":"+filepath.ToSlash(path))
	if err != nil {
		return nil, err
	}
	return []byte(out), nil
}

// Stage stages exactly the given paths.
func (c *Client) Stage(ctx context.Context, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	args := append([]string{"add", "--"}, paths...)
	_, err := c.run(ctx, 2*time.Minute, args...)
	return err
}

// CommitStaged creates a commit from whatever is currently staged.
func (c *Client) CommitStaged(ctx context.Context, message string) (string, error) {
	return c.run(ctx, 2*time.Minute,
		"-c", "user.name=agents-hub",
		"-c", "user.email=agents-hub@localhost",
		"commit", "-m", message)
}

// Unstage removes paths from the index without touching the working tree.
func (c *Client) Unstage(ctx context.Context, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	args := append([]string{"reset", "-q", "--"}, paths...)
	_, err := c.run(ctx, time.Minute, args...)
	return err
}

// Pull fetches and fast-forwards the current branch.
func (c *Client) Pull(ctx context.Context) (string, error) {
	return c.PullFFOnly(ctx)
}

// PullFFOnly fetches and fast-forwards the current branch, refusing any merge
// or rebase fallback.
func (c *Client) PullFFOnly(ctx context.Context) (string, error) {
	return c.run(ctx, 5*time.Minute, "pull", "--ff-only")
}

// Commit stages the given paths and commits them. An empty path list stages
// everything, which is only safe when the caller has already scanned for
// secrets.
//
// The identity is supplied per-command instead of relying on a global git
// config: the container usually has none, and editing the operator's global
// config from a plugin would be an unwanted side effect.
func (c *Client) Commit(ctx context.Context, message string, paths []string) (string, error) {
	if len(paths) == 0 {
		if _, err := c.run(ctx, 2*time.Minute, "add", "-A"); err != nil {
			return "", err
		}
	} else if err := c.Stage(ctx, paths); err != nil {
		return "", err
	}
	return c.CommitStaged(ctx, message)
}

// Push publishes the current branch. Force is never used.
func (c *Client) Push(ctx context.Context) (string, error) {
	return c.run(ctx, 5*time.Minute, "push")
}

func splitNUL(out string) []string {
	parts := strings.Split(out, "\x00")
	res := make([]string, 0, len(parts))
	for _, p := range parts {
		if p != "" {
			res = append(res, p)
		}
	}
	return res
}

// TopLevel reports the repository root that contains dir.
func TopLevel(dir string) (string, error) {
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("not a directory: %s", dir)
	}
	for current := filepath.Clean(dir); ; current = filepath.Dir(current) {
		if _, err := os.Stat(filepath.Join(current, ".git")); err == nil {
			return current, nil
		}
		parent := filepath.Dir(current)
		if parent == current {
			return "", errors.New("no git repository found")
		}
	}
}
