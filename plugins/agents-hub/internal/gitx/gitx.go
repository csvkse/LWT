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

// CommandError carries stderr so the caller can report the real reason.
type CommandError struct {
	Args   []string
	Stderr string
	Err    error
}

func (e *CommandError) Error() string {
	msg := strings.TrimSpace(e.Stderr)
	if msg == "" {
		msg = e.Err.Error()
	}
	return fmt.Sprintf("git %s: %s", strings.Join(e.Args, " "), msg)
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
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=/bin/true")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return stdout.String(), &CommandError{Args: args, Stderr: stderr.String(), Err: err}
	}
	return stdout.String(), nil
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
		st.Error = err.Error()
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

// Pull fetches and fast-forwards the current branch.
func (c *Client) Pull(ctx context.Context) (string, error) {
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
	} else {
		args := append([]string{"add", "--"}, paths...)
		if _, err := c.run(ctx, 2*time.Minute, args...); err != nil {
			return "", err
		}
	}
	return c.run(ctx, 2*time.Minute,
		"-c", "user.name=agents-hub",
		"-c", "user.email=agents-hub@localhost",
		"commit", "-m", message)
}

// Push publishes the current branch. Force is never used.
func (c *Client) Push(ctx context.Context) (string, error) {
	return c.run(ctx, 5*time.Minute, "push")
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
