package hub

import (
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func requireGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=/bin/true")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func gitCommitAll(t *testing.T, dir, message string) {
	t.Helper()
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", message)
}

// newGitFixture builds a bare remote with an initial commit plus two clones:
// seed (used to advance the remote) and work (the hub root).
func newGitFixture(t *testing.T) (remote, seed, work string) {
	t.Helper()
	requireGit(t)
	base := t.TempDir()
	remote = filepath.Join(base, "remote.git")
	runGit(t, base, "init", "--bare", remote)

	seed = filepath.Join(base, "seed")
	runGit(t, base, "clone", remote, seed)
	if err := os.WriteFile(filepath.Join(seed, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seed, "CLAUDE.md"), []byte("# master prompt\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, seed, "initial commit")
	runGit(t, seed, "push", "-u", "origin", "HEAD")

	work = filepath.Join(base, "work")
	runGit(t, base, "clone", remote, work)
	return remote, seed, work
}

func newGitServer(t *testing.T, root string) *Server {
	t.Helper()
	srv, err := New(Config{Root: root, VolumeDir: t.TempDir(), BridgeTok: testToken, Version: "test"})
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"allowWrites": true,
		"confirm":     true,
	})
	if code != http.StatusOK {
		t.Fatalf("enable writes = %d: %v", code, body)
	}
	return srv
}

func waitJob(t *testing.T, srv *Server, id string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		code, body := do(t, srv, http.MethodGet, "/jobs/"+id, nil)
		if code != http.StatusOK {
			t.Fatalf("job status = %d: %v", code, body)
		}
		job, _ := body["job"].(map[string]any)
		state, _ := job["state"].(string)
		if state != "queued" && state != "running" {
			return job
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("job %s did not finish", id)
	return nil
}

func pushJobID(t *testing.T, srv *Server, code int, body map[string]any) string {
	t.Helper()
	if code != http.StatusAccepted {
		t.Fatalf("apply status = %d: %v", code, body)
	}
	jobID, _ := body["jobId"].(string)
	if jobID == "" {
		t.Fatalf("missing jobId: %v", body)
	}
	return jobID
}

func stringSlice(v any) []string {
	raw, _ := v.([]any)
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func containsString(items []string, want string) bool {
	for _, item := range items {
		if strings.Contains(item, want) {
			return true
		}
	}
	return false
}

func TestPullPreviewAndApply(t *testing.T) {
	_, seed, work := newGitFixture(t)
	// Advance the remote from the seed clone.
	if err := os.WriteFile(filepath.Join(seed, "from-remote.md"), []byte("remote change\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, seed, "remote change")
	runGit(t, seed, "push")

	srv := newGitServer(t, work)
	beforeHead := runGit(t, work, "rev-parse", "HEAD")

	code, preview := do(t, srv, http.MethodPost, "/git/pull/preview", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("pull preview = %d: %v", code, preview)
	}
	blocked := stringSlice(preview["blocked"])
	if len(blocked) != 0 {
		t.Fatalf("unexpected blockers: %v", blocked)
	}
	if behind, _ := preview["behind"].(float64); behind != 1 {
		t.Fatalf("behind = %v, want 1", preview["behind"])
	}
	if ff, _ := preview["canFastForward"].(bool); !ff {
		t.Fatal("expected canFastForward")
	}
	if commits := stringSlice(preview["commits"]); len(commits) != 1 {
		t.Fatalf("commits = %v, want 1", commits)
	}
	if files := stringSlice(preview["files"]); !containsString(files, "from-remote.md") {
		t.Fatalf("files missing from-remote.md: %v", files)
	}
	planID, _ := preview["planId"].(string)
	if planID == "" {
		t.Fatal("missing planId")
	}
	// Preview must not move the branch.
	if afterHead := runGit(t, work, "rev-parse", "HEAD"); afterHead != beforeHead {
		t.Fatalf("preview moved HEAD: %s -> %s", beforeHead, afterHead)
	}

	code, body := do(t, srv, http.MethodPost, "/git/pull/apply", map[string]any{"planId": planID, "confirm": true})
	jobID := pushJobID(t, srv, code, body)
	job := waitJob(t, srv, jobID)
	if job["state"] != "succeeded" {
		t.Fatalf("pull apply job failed: %v", job)
	}
	if _, err := os.Stat(filepath.Join(work, "from-remote.md")); err != nil {
		t.Fatalf("pull did not update worktree: %v", err)
	}
	if afterHead := runGit(t, work, "rev-parse", "HEAD"); afterHead == beforeHead {
		t.Fatal("pull did not advance HEAD")
	}

	// Plan is single-use.
	code, _ = do(t, srv, http.MethodPost, "/git/pull/apply", map[string]any{"planId": planID, "confirm": true})
	if code != http.StatusGone {
		t.Fatalf("reused plan = %d, want 410", code)
	}
}

func TestPullPreviewDetectsNonFastForward(t *testing.T) {
	_, seed, work := newGitFixture(t)
	if err := os.WriteFile(filepath.Join(work, "local.md"), []byte("local\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, work, "local commit")

	if err := os.WriteFile(filepath.Join(seed, "remote.md"), []byte("remote\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, seed, "remote commit")
	runGit(t, seed, "push")

	srv := newGitServer(t, work)
	code, preview := do(t, srv, http.MethodPost, "/git/pull/preview", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("pull preview = %d: %v", code, preview)
	}
	if blocked := stringSlice(preview["blocked"]); !containsString(blocked, "diverge") {
		t.Fatalf("expected divergence blocker, got %v", blocked)
	}
	planID, _ := preview["planId"].(string)
	code, body := do(t, srv, http.MethodPost, "/git/pull/apply", map[string]any{"planId": planID, "confirm": true})
	if code != http.StatusConflict {
		t.Fatalf("blocked pull apply = %d, want 409: %v", code, body)
	}
	if code, _ := do(t, srv, http.MethodPost, "/git/pull/apply", map[string]any{"planId": planID, "confirm": true}); code != http.StatusGone {
		t.Fatalf("plan should be consumed after blocked apply, got %d", code)
	}
}

func TestPullApplyRejectsFingerprintChange(t *testing.T) {
	_, seed, work := newGitFixture(t)
	if err := os.WriteFile(filepath.Join(seed, "remote.md"), []byte("remote\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, seed, "remote commit")
	runGit(t, seed, "push")

	srv := newGitServer(t, work)
	code, preview := do(t, srv, http.MethodPost, "/git/pull/preview", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("pull preview = %d: %v", code, preview)
	}
	planID, _ := preview["planId"].(string)

	// Dirty the worktree between preview and apply.
	if err := os.WriteFile(filepath.Join(work, "README.md"), []byte("changed locally\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, body := do(t, srv, http.MethodPost, "/git/pull/apply", map[string]any{"planId": planID, "confirm": true})
	if code != http.StatusConflict {
		t.Fatalf("stale pull apply = %d, want 409: %v", code, body)
	}
	if codeStr, _ := body["code"].(string); codeStr != "FINGERPRINT_MISMATCH" {
		t.Fatalf("code = %q, want FINGERPRINT_MISMATCH", codeStr)
	}
}

func TestPushPreviewAndApply(t *testing.T) {
	remote, _, work := newGitFixture(t)
	if err := os.WriteFile(filepath.Join(work, "README.md"), []byte("hello\nupdated\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newGitServer(t, work)
	code, preview := do(t, srv, http.MethodPost, "/git/push/preview", map[string]any{"message": "sync agents"})
	if code != http.StatusOK {
		t.Fatalf("push preview = %d: %v", code, preview)
	}
	if blocked := stringSlice(preview["blocked"]); len(blocked) != 0 {
		t.Fatalf("unexpected blockers: %v", blocked)
	}
	if paths := stringSlice(preview["paths"]); !containsString(paths, "README.md") {
		t.Fatalf("paths missing README.md: %v", paths)
	}
	if findings, _ := preview["findings"].([]any); len(findings) != 0 {
		t.Fatalf("unexpected findings: %v", findings)
	}
	// Preview must not stage or commit anything.
	if staged := runGit(t, work, "diff", "--cached", "--name-only"); staged != "" {
		t.Fatalf("preview staged files: %q", staged)
	}
	if logCount := runGit(t, work, "rev-list", "--count", "HEAD"); logCount != "1" {
		t.Fatalf("preview created a commit: %s", logCount)
	}
	planID, _ := preview["planId"].(string)
	code, body := do(t, srv, http.MethodPost, "/git/push/apply", map[string]any{"planId": planID, "confirm": true})
	jobID := pushJobID(t, srv, code, body)
	job := waitJob(t, srv, jobID)
	if job["state"] != "succeeded" {
		t.Fatalf("push apply job failed: %v", job)
	}
	result, _ := job["result"].(map[string]any)
	if committed, _ := result["committed"].(bool); !committed {
		t.Fatalf("result.committed = false: %v", result)
	}
	if pushed, _ := result["pushed"].(bool); !pushed {
		t.Fatalf("result.pushed = false: %v", result)
	}
	if subject := runGit(t, remote, "log", "-1", "--format=%s"); subject != "sync agents" {
		t.Fatalf("remote subject = %q", subject)
	}
}

func TestPushPreviewBlocksSecrets(t *testing.T) {
	_, _, work := newGitFixture(t)
	// Build the token dynamically so no literal credential lives in this file.
	fakeToken := "sk-" + "proj-" + strings.Repeat("a", 40)
	if err := os.WriteFile(filepath.Join(work, "notes.md"), []byte("token: "+fakeToken+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newGitServer(t, work)
	code, preview := do(t, srv, http.MethodPost, "/git/push/preview", map[string]any{"message": "add notes"})
	if code != http.StatusOK {
		t.Fatalf("push preview = %d: %v", code, preview)
	}
	if blocked := stringSlice(preview["blocked"]); !containsString(blocked, "credential") {
		t.Fatalf("expected credential blocker, got %v", blocked)
	}
	if findings, _ := preview["findings"].([]any); len(findings) == 0 {
		t.Fatal("expected findings for secret")
	}
	planID, _ := preview["planId"].(string)
	code, body := do(t, srv, http.MethodPost, "/git/push/apply", map[string]any{"planId": planID, "confirm": true})
	if code != http.StatusConflict {
		t.Fatalf("blocked push apply = %d, want 409: %v", code, body)
	}
	if staged := runGit(t, work, "diff", "--cached", "--name-only"); staged != "" {
		t.Fatalf("blocked push staged files: %q", staged)
	}
}

func TestPushPreviewBlocksRemoteAhead(t *testing.T) {
	_, seed, work := newGitFixture(t)
	if err := os.WriteFile(filepath.Join(seed, "remote.md"), []byte("remote\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, seed, "remote commit")
	runGit(t, seed, "push")

	if err := os.WriteFile(filepath.Join(work, "local.md"), []byte("local\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := newGitServer(t, work)
	code, preview := do(t, srv, http.MethodPost, "/git/push/preview", map[string]any{"message": "local change"})
	if code != http.StatusOK {
		t.Fatalf("push preview = %d: %v", code, preview)
	}
	if blocked := stringSlice(preview["blocked"]); !containsString(blocked, "pull before pushing") {
		t.Fatalf("expected remote-ahead blocker, got %v", blocked)
	}
}

func TestPushApplyRejectsFingerprintChange(t *testing.T) {
	_, _, work := newGitFixture(t)
	if err := os.WriteFile(filepath.Join(work, "a.md"), []byte("one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := newGitServer(t, work)
	code, preview := do(t, srv, http.MethodPost, "/git/push/preview", map[string]any{"message": "add a"})
	if code != http.StatusOK {
		t.Fatalf("push preview = %d: %v", code, preview)
	}
	planID, _ := preview["planId"].(string)

	if err := os.WriteFile(filepath.Join(work, "a.md"), []byte("two\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, body := do(t, srv, http.MethodPost, "/git/push/apply", map[string]any{"planId": planID, "confirm": true})
	if code != http.StatusConflict {
		t.Fatalf("stale push apply = %d, want 409: %v", code, body)
	}
	if codeStr, _ := body["code"].(string); codeStr != "FINGERPRINT_MISMATCH" {
		t.Fatalf("code = %q, want FINGERPRINT_MISMATCH", codeStr)
	}
}

func TestLegacyGitPullRequiresWrites(t *testing.T) {
	_, _, work := newGitFixture(t)
	srv, err := New(Config{Root: work, VolumeDir: t.TempDir(), BridgeTok: testToken, Version: "test"})
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	code, body := do(t, srv, http.MethodPost, "/git/pull", map[string]any{"confirm": true})
	if code != http.StatusForbidden {
		t.Fatalf("legacy pull while read-only = %d, want 403: %v", code, body)
	}
}
