package gitx

import (
	"strings"
	"testing"
)

func TestSanitizeMasksCredentials(t *testing.T) {
	secretToken := "ghp_" + strings.Repeat("a", 36)
	input := "fatal: unable to access 'https://user:" + secretToken +
		"@github.com/example/repo.git/': Authentication failed; token=supersecretvalue; Authorization: Bearer abcdefghijklmnopqrstuvwxyz"
	out := Sanitize(input)
	for _, leaked := range []string{secretToken, "user:" + secretToken, "supersecretvalue", "abcdefghijklmnopqrstuvwxyz"} {
		if strings.Contains(out, leaked) {
			t.Fatalf("sanitized output leaked %q: %s", leaked, out)
		}
	}
	if !strings.Contains(out, "https://***@github.com/example/repo.git/") {
		t.Fatalf("URL userinfo not masked: %s", out)
	}
}

func TestCommandErrorSanitizesStderr(t *testing.T) {
	err := &CommandError{
		Args:   []string{"fetch"},
		Stderr: "remote: Invalid username or password. token=verysecretvalue123\n",
		Err:    errorsNew("exit status 128"),
	}
	msg := err.Error()
	if strings.Contains(msg, "verysecretvalue123") {
		t.Fatalf("error leaked token: %s", msg)
	}
	if !strings.Contains(msg, "token=***") {
		t.Fatalf("token not masked: %s", msg)
	}
}

func TestGitEnvIsNonInteractive(t *testing.T) {
	env := gitEnv()
	joined := strings.Join(env, "\n")
	for _, want := range []string{
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=/bin/true",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("env missing %s", want)
		}
	}
	if !strings.Contains(joined, "BatchMode=yes") && !strings.Contains(joined, "GIT_SSH_COMMAND=") {
		t.Fatalf("non-interactive SSH environment not set")
	}
}

// errorsNew avoids importing errors just for one call site while keeping the
// test readable.
func errorsNew(msg string) error { return &simpleError{msg} }

type simpleError struct{ msg string }

func (e *simpleError) Error() string { return e.msg }
