package hub

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/agents-hub/internal/gitx"
	"linuxwebtool.local/agents-hub/internal/guard"
)

// gitPlanTTL bounds how long a previewed pull/push plan stays applicable.
const gitPlanTTL = 5 * time.Minute

type gitPlanKind string

const (
	gitPlanPull gitPlanKind = "pull"
	gitPlanPush gitPlanKind = "push"
)

// gitPlan is an in-memory, single-use preview result. Apply must present the
// plan id and the repository must still match the recorded fingerprint.
type gitPlan struct {
	ID          string
	Kind        gitPlanKind
	Root        string
	Fingerprint string
	Branch      string
	Upstream    string
	Message     string
	Paths       []string
	Blocked     []string
	Created     time.Time
	Expires     time.Time
}

type gitPlanCache struct {
	mu      sync.Mutex
	entries map[string]gitPlan
}

func newGitPlanCache() *gitPlanCache {
	return &gitPlanCache{entries: map[string]gitPlan{}}
}

func (c *gitPlanCache) put(plan gitPlan) {
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	for id, entry := range c.entries {
		if now.After(entry.Expires) {
			delete(c.entries, id)
		}
	}
	c.entries[plan.ID] = plan
}

// take consumes a plan once. Expired plans and plans of another kind are
// discarded.
func (c *gitPlanCache) take(id string, kind gitPlanKind) (gitPlan, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	plan, ok := c.entries[id]
	if !ok {
		return gitPlan{}, false
	}
	delete(c.entries, id)
	if plan.Kind != kind || time.Now().After(plan.Expires) {
		return gitPlan{}, false
	}
	return plan, true
}

// JobRequest is the shared async submission body.
type JobRequest struct {
	Message string `json:"message"`
	Confirm bool   `json:"confirm"`
}

// GitApplyRequest confirms a previewed plan.
type GitApplyRequest struct {
	PlanID  string `json:"planId"`
	Confirm bool   `json:"confirm"`
}

// pendingFile is one changed path from porcelain v2.
type pendingFile struct {
	Path   string `json:"path"`
	Status string `json:"status"`
	Staged bool   `json:"staged"`
}

func parseStatusV2Entries(raw string) []pendingFile {
	tokens := strings.Split(raw, "\x00")
	out := make([]pendingFile, 0)
	for i := 0; i < len(tokens); i++ {
		rec := tokens[i]
		if rec == "" {
			continue
		}
		switch rec[0] {
		case '?':
			if len(rec) > 2 {
				out = append(out, pendingFile{Path: rec[2:], Status: "??", Staged: false})
			}
		case '1':
			fields := strings.SplitN(rec, " ", 9)
			if len(fields) == 9 && len(fields[1]) >= 2 {
				out = append(out, pendingFile{Path: fields[8], Status: fields[1], Staged: fields[1][0] != '.'})
			}
		case '2':
			fields := strings.SplitN(rec, " ", 10)
			if len(fields) == 10 && len(fields[1]) >= 2 {
				out = append(out, pendingFile{Path: fields[9], Status: fields[1], Staged: fields[1][0] != '.'})
			}
			i++ // skip the original path token that follows a rename record
		case 'u':
			fields := strings.SplitN(rec, " ", 11)
			if len(fields) == 11 && len(fields[1]) >= 2 {
				out = append(out, pendingFile{Path: fields[10], Status: fields[1], Staged: true})
			}
		}
	}
	return out
}

func parseStatusV2Paths(raw string) []string {
	entries := parseStatusV2Entries(raw)
	paths := make([]string, 0, len(entries))
	for _, entry := range entries {
		paths = append(paths, entry.Path)
	}
	return paths
}

func hashFile(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	sum := sha256.New()
	if _, err := io.Copy(sum, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(sum.Sum(nil)), nil
}

// repoFingerprint hashes HEAD, the index, worktree change contents, the
// upstream ref and the pending commit message. Any drift invalidates a plan.
func repoFingerprint(ctx context.Context, client *gitx.Client, root, message string) (string, error) {
	h := sha256.New()
	write := func(part string) {
		_, _ = h.Write([]byte(part))
		_, _ = h.Write([]byte{0})
	}

	head, err := client.RevParse(ctx, "HEAD")
	if err != nil {
		head = ""
	}
	write("head:" + head)

	index, err := client.Run(ctx, 30*time.Second, "ls-files", "-s", "-z")
	if err != nil {
		return "", err
	}
	write("index:" + index)

	status, err := client.StatusV2(ctx)
	if err != nil {
		return "", err
	}
	write("status:" + status)

	for _, rel := range parseStatusV2Paths(status) {
		full := filepath.Join(root, filepath.FromSlash(rel))
		info, statErr := os.Lstat(full)
		if statErr != nil || !info.Mode().IsRegular() {
			write("file:" + rel + ":absent")
			continue
		}
		sum, hashErr := hashFile(full)
		if hashErr != nil {
			return "", hashErr
		}
		write(fmt.Sprintf("file:%s:%d:%s", rel, info.Size(), sum))
	}

	upstreamRef, err := client.RevParse(ctx, "@{u}")
	if err != nil {
		upstreamRef = ""
	}
	write("upstream:" + upstreamRef)
	write("message:" + message)

	return hex.EncodeToString(h.Sum(nil)), nil
}

func appendUnique(dst []string, items ...string) []string {
	seen := make(map[string]struct{}, len(dst))
	for _, existing := range dst {
		seen[existing] = struct{}{}
	}
	for _, item := range items {
		if _, ok := seen[item]; ok {
			continue
		}
		seen[item] = struct{}{}
		dst = append(dst, item)
	}
	return dst
}

func dedupeFindings(findings []guard.Finding) []guard.Finding {
	seen := map[string]struct{}{}
	out := make([]guard.Finding, 0, len(findings))
	for _, f := range findings {
		key := f.Rule + "\x00" + f.Path + "\x00" + fmt.Sprintf("%d", f.Line) + "\x00" + f.Masked
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, f)
	}
	return out
}

// scanStagedContent reads index blobs for the given paths and applies the
// credential guard. Deleted/missing blobs are skipped.
func scanStagedContent(ctx context.Context, client *gitx.Client, paths []string) []guard.Finding {
	findings := make([]guard.Finding, 0)
	for _, rel := range paths {
		if reason, denied := guard.DenyReason(rel); denied {
			if filepath.ToSlash(rel) == guard.AuthPromptPath {
				if raw, err := client.ShowStaged(ctx, rel); err == nil {
					findings = append(findings, guard.ScanAuthPrompt(raw)...)
					continue
				}
			}
			findings = append(findings, guard.Finding{Rule: "dangerous-file", Path: rel, Masked: reason})
			continue
		}
		raw, err := client.ShowStaged(ctx, rel)
		if err != nil || bytes.IndexByte(raw, 0) >= 0 {
			continue
		}
		findings = append(findings, guard.ScanText(rel, raw)...)
	}
	return findings
}

func gitErrText(err error) string {
	if err == nil {
		return ""
	}
	return gitx.Sanitize(err.Error())
}

// ---------- legacy git endpoints (kept compatible, now locked and gated) ----------

func (s *Server) handleGitPull(w http.ResponseWriter, _ *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	cfg := s.Settings()
	job := s.jobs.start("git-pull", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		s.gitMu.Lock()
		defer s.gitMu.Unlock()
		report(10, "resolving git")
		client, err := s.gitClient(cfg.Root)
		if err != nil {
			s.audit("git-pull", cfg.Root, gitErrText(err), false)
			return nil, err
		}
		report(40, "pulling (fast-forward only)")
		out, err := client.PullFFOnly(ctx)
		if err != nil {
			s.audit("git-pull", cfg.Root, gitErrText(err), false)
			return nil, err
		}
		report(90, "done")
		s.audit("git-pull", cfg.Root, "pulled", true)
		return map[string]any{"output": out}, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

func (s *Server) handleGitCommitPush(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req JobRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if strings.TrimSpace(req.Message) == "" {
		writeErr(w, http.StatusBadRequest, "MESSAGE_REQUIRED", "commit message is required")
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to commit and push")
		return
	}

	cfg := s.Settings()
	job := s.jobs.start("git-commit-push", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		s.gitMu.Lock()
		defer s.gitMu.Unlock()
		// Refuse to publish a repository that currently contains credentials:
		// the scanner runs before staging so a leak is caught pre-commit.
		report(5, "scanning for credentials")
		findings, err := guard.Scan(cfg.Root)
		if err != nil {
			s.audit("git-commit-push", cfg.Root, gitErrText(err), false)
			return nil, err
		}
		if len(findings) > 0 {
			msg := fmt.Sprintf("refusing to commit: %d credential finding(s), see the credentials panel", len(findings))
			s.audit("git-commit-push", cfg.Root, msg, false)
			return nil, errors.New(msg)
		}
		client, err := s.gitClient(cfg.Root)
		if err != nil {
			s.audit("git-commit-push", cfg.Root, gitErrText(err), false)
			return nil, err
		}
		report(30, "staging")
		if _, err := client.Commit(ctx, req.Message, nil); err != nil {
			s.audit("git-commit-push", cfg.Root, gitErrText(err), false)
			return nil, err
		}
		commit, _ := client.RevParse(ctx, "HEAD")
		report(65, "pushing")
		out, err := client.Push(ctx)
		if err != nil {
			reason := gitErrText(err)
			s.audit("git-commit-push", cfg.Root, "committed but push failed: "+reason, false)
			return nil, &PartialJobError{
				Result: map[string]any{"committed": true, "pushed": false, "commit": commit, "reason": reason},
				Err:    fmt.Errorf("已提交但推送失败 (commit %s): %s", commit, reason),
			}
		}
		s.audit("git-commit-push", cfg.Root, gitx.Sanitize(req.Message), true)
		report(95, "done")
		return map[string]any{"committed": true, "pushed": true, "commit": commit, "output": out}, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

// ---------- pull preview / apply ----------

func (s *Server) handleGitPullPreview(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	s.gitMu.Lock()
	defer s.gitMu.Unlock()

	client, err := s.gitClient(cfg.Root)
	if err != nil {
		s.audit("git-pull-preview", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusInternalServerError, "GIT_UNAVAILABLE", gitErrText(err))
		return
	}
	payload, err := s.buildPullPreview(r.Context(), cfg.Root, client)
	if err != nil {
		s.audit("git-pull-preview", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusConflict, "GIT_PULL_PREVIEW_FAILED", gitErrText(err))
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) buildPullPreview(ctx context.Context, root string, client *gitx.Client) (map[string]any, error) {
	blocked := make([]string, 0)
	commits := make([]string, 0)
	files := make([]string, 0)
	conflicts := make([]string, 0)

	branch, err := client.Branch(ctx)
	if err != nil {
		return nil, err
	}
	head, _ := client.RevParse(ctx, "HEAD")
	if branch == "HEAD" {
		blocked = append(blocked, "detached HEAD: checkout a branch before pulling")
	}

	upstream, upstreamErr := client.Upstream(ctx)
	if upstreamErr != nil {
		upstream = ""
		blocked = append(blocked, "no upstream branch configured")
	}

	fetchErr := client.Fetch(ctx)
	if fetchErr != nil {
		if upstreamErr != nil {
			// No remote/upstream to fetch from; the blocker above already says
			// what the operator needs to fix.
		} else {
			return nil, fmt.Errorf("fetch failed: %w", fetchErr)
		}
	}

	ahead, behind := 0, 0
	canFastForward := false
	diffStat := ""
	if branch != "HEAD" && upstreamErr == nil && fetchErr == nil {
		a, b, countErr := client.AheadBehind(ctx, "HEAD...@{u}")
		if countErr != nil {
			return nil, countErr
		}
		ahead, behind = a, b

		ff, ffErr := client.IsAncestor(ctx, "HEAD", "@{u}")
		if ffErr != nil {
			return nil, ffErr
		}
		canFastForward = ff

		if behind == 0 {
			blocked = append(blocked, "already up to date with upstream")
		} else if !canFastForward {
			blocked = append(blocked, fmt.Sprintf("branches have diverged (ahead %d, behind %d); fast-forward only pull is not possible", ahead, behind))
		} else {
			log, logErr := client.LogRange(ctx, "HEAD..@{u}", 100)
			if logErr != nil {
				return nil, logErr
			}
			commits = log

			changed, changedErr := client.ChangedFiles(ctx, "HEAD..@{u}")
			if changedErr != nil {
				return nil, changedErr
			}
			files = changed

			stat, statErr := client.DiffStat(ctx, "HEAD..@{u}")
			if statErr != nil {
				return nil, statErr
			}
			diffStat = stat

			statusRaw, statusErr := client.StatusV2(ctx)
			if statusErr != nil {
				return nil, statusErr
			}
			upstreamSet := make(map[string]struct{}, len(changed))
			for _, p := range changed {
				upstreamSet[p] = struct{}{}
			}
			for _, dirty := range parseStatusV2Paths(statusRaw) {
				if _, hit := upstreamSet[dirty]; hit {
					conflicts = append(conflicts, dirty)
				}
			}
			if len(conflicts) > 0 {
				blocked = append(blocked, fmt.Sprintf("%d local change(s) would be overwritten: %s", len(conflicts), strings.Join(conflicts, ", ")))
			}
		}
	}

	fingerprint, err := repoFingerprint(ctx, client, root, "")
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	expires := now.Add(gitPlanTTL)
	plan := gitPlan{
		ID:          randomID("gitpull"),
		Kind:        gitPlanPull,
		Root:        root,
		Fingerprint: fingerprint,
		Branch:      branch,
		Upstream:    upstream,
		Blocked:     blocked,
		Created:     now,
		Expires:     expires,
	}
	s.gitPlans.put(plan)

	return map[string]any{
		"ok":              true,
		"planId":          plan.ID,
		"expiresAt":       expires.Format(time.RFC3339),
		"branch":          branch,
		"upstream":        upstream,
		"head":            head,
		"ahead":           ahead,
		"behind":          behind,
		"canFastForward":  canFastForward,
		"commits":         commits,
		"files":           files,
		"diffStat":        diffStat,
		"dirtyConflicts":  conflicts,
		"blocked":         blocked,
	}, nil
}

func (s *Server) handleGitPullApply(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req GitApplyRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to apply the pull plan")
		return
	}
	if strings.TrimSpace(req.PlanID) == "" {
		writeErr(w, http.StatusBadRequest, "PLAN_REQUIRED", "planId is required")
		return
	}
	plan, ok := s.gitPlans.take(req.PlanID, gitPlanPull)
	if !ok {
		writeErr(w, http.StatusGone, "PLAN_EXPIRED", "plan not found or expired; run preview again")
		return
	}
	cfg := s.Settings()
	if plan.Root != cfg.Root {
		s.audit("git-pull-apply", cfg.Root, "plan root changed", false)
		writeErr(w, http.StatusConflict, "PLAN_STALE", "repository root changed since preview; run preview again")
		return
	}
	if len(plan.Blocked) > 0 {
		msg := strings.Join(plan.Blocked, "; ")
		s.audit("git-pull-apply", cfg.Root, "plan blocked: "+msg, false)
		writeErr(w, http.StatusConflict, "PLAN_BLOCKED", msg)
		return
	}

	// Hold the repository lock from fingerprint validation through job end.
	s.gitMu.Lock()
	client, err := s.gitClient(cfg.Root)
	if err != nil {
		s.gitMu.Unlock()
		s.audit("git-pull-apply", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusInternalServerError, "GIT_UNAVAILABLE", gitErrText(err))
		return
	}
	fingerprint, err := repoFingerprint(r.Context(), client, cfg.Root, "")
	if err != nil {
		s.gitMu.Unlock()
		s.audit("git-pull-apply", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusInternalServerError, "GIT_STATE_FAILED", gitErrText(err))
		return
	}
	if fingerprint != plan.Fingerprint {
		s.gitMu.Unlock()
		s.audit("git-pull-apply", cfg.Root, "fingerprint mismatch", false)
		writeErr(w, http.StatusConflict, "FINGERPRINT_MISMATCH", "repository state changed since preview; run preview again")
		return
	}

	job := s.jobs.start("git-pull-apply", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		defer s.gitMu.Unlock()
		report(10, "resolving git")
		client, err := s.gitClient(cfg.Root)
		if err != nil {
			s.audit("git-pull-apply", cfg.Root, gitErrText(err), false)
			return nil, err
		}
		report(35, "pulling (fast-forward only)")
		out, err := client.PullFFOnly(ctx)
		if err != nil {
			s.audit("git-pull-apply", cfg.Root, gitErrText(err), false)
			return nil, fmt.Errorf("%s", gitErrText(err))
		}
		head, _ := client.RevParse(ctx, "HEAD")
		s.audit("git-pull-apply", cfg.Root, "pulled "+plan.Upstream, true)
		report(95, "done")
		return map[string]any{"output": out, "head": head, "branch": plan.Branch, "upstream": plan.Upstream}, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

// ---------- push preview / apply ----------

type GitPushPreviewRequest struct {
	Message string `json:"message"`
}

// collectPendingFindings scans both worktree contents of pending files and the
// staged index blobs so partially staged secrets cannot slip past.
func collectPendingFindings(ctx context.Context, root string, client *gitx.Client, entries []pendingFile) ([]guard.Finding, error) {
	allPaths := make([]string, 0, len(entries))
	stagedPaths := make([]string, 0)
	for _, entry := range entries {
		allPaths = append(allPaths, entry.Path)
		if entry.Staged {
			stagedPaths = append(stagedPaths, entry.Path)
		}
	}
	findings, err := guard.ScanPaths(root, allPaths)
	if err != nil {
		return nil, err
	}
	if staged, stagedErr := client.StagedFiles(ctx); stagedErr == nil {
		for _, p := range staged {
			stagedPaths = appendUnique(stagedPaths, p)
		}
	}
	findings = append(findings, scanStagedContent(ctx, client, stagedPaths)...)
	return dedupeFindings(findings), nil
}

func (s *Server) handleGitPushPreview(w http.ResponseWriter, r *http.Request) {
	var req GitPushPreviewRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	message := strings.TrimSpace(req.Message)
	if message == "" {
		writeErr(w, http.StatusBadRequest, "MESSAGE_REQUIRED", "commit message is required")
		return
	}
	cfg := s.Settings()
	s.gitMu.Lock()
	defer s.gitMu.Unlock()

	client, err := s.gitClient(cfg.Root)
	if err != nil {
		s.audit("git-push-preview", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusInternalServerError, "GIT_UNAVAILABLE", gitErrText(err))
		return
	}
	payload, err := s.buildPushPreview(r.Context(), cfg.Root, client, message)
	if err != nil {
		s.audit("git-push-preview", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusConflict, "GIT_PUSH_PREVIEW_FAILED", gitErrText(err))
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) buildPushPreview(ctx context.Context, root string, client *gitx.Client, message string) (map[string]any, error) {
	blocked := make([]string, 0)
	commits := make([]string, 0)
	findings := make([]guard.Finding, 0)
	entries := make([]pendingFile, 0)

	branch, err := client.Branch(ctx)
	if err != nil {
		return nil, err
	}
	if branch == "HEAD" {
		blocked = append(blocked, "detached HEAD: checkout a branch before pushing")
	}

	upstream, upstreamErr := client.Upstream(ctx)
	if upstreamErr != nil {
		upstream = ""
		blocked = append(blocked, "no upstream branch configured")
	}

	fetchErr := client.Fetch(ctx)
	if fetchErr != nil && upstreamErr == nil {
		return nil, fmt.Errorf("fetch failed: %w", fetchErr)
	}

	ahead, behind := 0, 0
	if branch != "HEAD" && upstreamErr == nil && fetchErr == nil {
		a, b, countErr := client.AheadBehind(ctx, "HEAD...@{u}")
		if countErr != nil {
			return nil, countErr
		}
		ahead, behind = a, b
		if behind > 0 {
			blocked = append(blocked, fmt.Sprintf("remote is ahead by %d commit(s); pull before pushing", behind))
		}
		log, logErr := client.LogRange(ctx, "@{u}..HEAD", 100)
		if logErr != nil {
			return nil, logErr
		}
		commits = log
	}

	statusRaw, err := client.StatusV2(ctx)
	if err != nil {
		return nil, err
	}
	entries = append(entries, parseStatusV2Entries(statusRaw)...)

	findings, err = collectPendingFindings(ctx, root, client, entries)
	if err != nil {
		return nil, err
	}
	if len(findings) > 0 {
		blocked = append(blocked, fmt.Sprintf("%d credential finding(s) in pending files", len(findings)))
	}

	paths := make([]string, 0, len(entries))
	for _, entry := range entries {
		paths = append(paths, entry.Path)
	}
	if len(paths) == 0 && len(commits) == 0 {
		blocked = append(blocked, "nothing to commit or push")
	}

	fingerprint, err := repoFingerprint(ctx, client, root, message)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	expires := now.Add(gitPlanTTL)
	plan := gitPlan{
		ID:          randomID("gitpush"),
		Kind:        gitPlanPush,
		Root:        root,
		Fingerprint: fingerprint,
		Branch:      branch,
		Upstream:    upstream,
		Message:     message,
		Paths:       paths,
		Blocked:     blocked,
		Created:     now,
		Expires:     expires,
	}
	s.gitPlans.put(plan)

	return map[string]any{
		"ok":         true,
		"planId":     plan.ID,
		"expiresAt":  expires.Format(time.RFC3339),
		"branch":     branch,
		"upstream":   upstream,
		"ahead":      ahead,
		"behind":     behind,
		"message":    message,
		"files":      entries,
		"paths":      paths,
		"findings":   findings,
		"commits":    commits,
		"blocked":    blocked,
	}, nil
}

func (s *Server) handleGitPushApply(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req GitApplyRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to apply the push plan")
		return
	}
	if strings.TrimSpace(req.PlanID) == "" {
		writeErr(w, http.StatusBadRequest, "PLAN_REQUIRED", "planId is required")
		return
	}
	plan, ok := s.gitPlans.take(req.PlanID, gitPlanPush)
	if !ok {
		writeErr(w, http.StatusGone, "PLAN_EXPIRED", "plan not found or expired; run preview again")
		return
	}
	cfg := s.Settings()
	if plan.Root != cfg.Root {
		s.audit("git-push-apply", cfg.Root, "plan root changed", false)
		writeErr(w, http.StatusConflict, "PLAN_STALE", "repository root changed since preview; run preview again")
		return
	}
	if len(plan.Blocked) > 0 {
		msg := strings.Join(plan.Blocked, "; ")
		s.audit("git-push-apply", cfg.Root, "plan blocked: "+msg, false)
		writeErr(w, http.StatusConflict, "PLAN_BLOCKED", msg)
		return
	}

	s.gitMu.Lock()
	client, err := s.gitClient(cfg.Root)
	if err != nil {
		s.gitMu.Unlock()
		s.audit("git-push-apply", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusInternalServerError, "GIT_UNAVAILABLE", gitErrText(err))
		return
	}
	fingerprint, err := repoFingerprint(r.Context(), client, cfg.Root, plan.Message)
	if err != nil {
		s.gitMu.Unlock()
		s.audit("git-push-apply", cfg.Root, gitErrText(err), false)
		writeErr(w, http.StatusInternalServerError, "GIT_STATE_FAILED", gitErrText(err))
		return
	}
	if fingerprint != plan.Fingerprint {
		s.gitMu.Unlock()
		s.audit("git-push-apply", cfg.Root, "fingerprint mismatch", false)
		writeErr(w, http.StatusConflict, "FINGERPRINT_MISMATCH", "repository state changed since preview; run preview again")
		return
	}

	job := s.jobs.start("git-push-apply", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		defer s.gitMu.Unlock()

		report(5, "scanning approved paths for credentials")
		findings, scanErr := guard.ScanPaths(cfg.Root, plan.Paths)
		if scanErr != nil {
			s.audit("git-push-apply", cfg.Root, gitErrText(scanErr), false)
			return nil, scanErr
		}
		stagedBefore, _ := client.StagedFiles(ctx)
		approved := make(map[string]struct{}, len(plan.Paths))
		for _, p := range plan.Paths {
			approved[p] = struct{}{}
		}
		preStaged := make([]string, 0)
		for _, p := range stagedBefore {
			if _, ok := approved[p]; ok {
				preStaged = append(preStaged, p)
			}
		}
		findings = append(findings, scanStagedContent(ctx, client, preStaged)...)
		findings = dedupeFindings(findings)
		if len(findings) > 0 {
			msg := fmt.Sprintf("refusing to commit: %d credential finding(s), see the credentials panel", len(findings))
			s.audit("git-push-apply", cfg.Root, msg, false)
			return nil, errors.New(msg)
		}

		report(20, "staging approved paths")
		if len(plan.Paths) > 0 {
			if err := client.Stage(ctx, plan.Paths); err != nil {
				s.audit("git-push-apply", cfg.Root, gitErrText(err), false)
				return nil, fmt.Errorf("%s", gitErrText(err))
			}
		}

		report(35, "re-scanning staged content")
		stagedPaths, err := client.StagedFiles(ctx)
		if err != nil {
			s.audit("git-push-apply", cfg.Root, gitErrText(err), false)
			return nil, fmt.Errorf("%s", gitErrText(err))
		}
		unexpected := make([]string, 0)
		for _, p := range stagedPaths {
			if _, ok := approved[p]; !ok {
				unexpected = append(unexpected, p)
			}
		}
		if len(unexpected) > 0 {
			_ = client.Unstage(ctx, plan.Paths)
			msg := "unexpected staged path(s) outside the approved plan: " + strings.Join(unexpected, ", ")
			s.audit("git-push-apply", cfg.Root, msg, false)
			return nil, errors.New(msg)
		}
		stagedFindings := dedupeFindings(scanStagedContent(ctx, client, stagedPaths))
		if len(stagedFindings) > 0 {
			_ = client.Unstage(ctx, plan.Paths)
			msg := fmt.Sprintf("refusing to commit: %d credential finding(s) detected in staged content", len(stagedFindings))
			s.audit("git-push-apply", cfg.Root, msg, false)
			return nil, errors.New(msg)
		}

		committed := false
		commitSHA := ""
		if len(stagedPaths) > 0 {
			report(50, "committing")
			if _, err := client.CommitStaged(ctx, plan.Message); err != nil {
				s.audit("git-push-apply", cfg.Root, gitErrText(err), false)
				return nil, fmt.Errorf("%s", gitErrText(err))
			}
			committed = true
			commitSHA, _ = client.RevParse(ctx, "HEAD")
		} else {
			commitSHA, _ = client.RevParse(ctx, "HEAD")
		}

		report(70, "pushing")
		out, err := client.Push(ctx)
		if err != nil {
			reason := gitErrText(err)
			s.audit("git-push-apply", cfg.Root, "committed but push failed: "+reason, false)
			if committed {
				return nil, &PartialJobError{
					Result: map[string]any{
						"committed": true,
						"pushed":    false,
						"commit":    commitSHA,
						"reason":    reason,
					},
					Err: fmt.Errorf("已提交但推送失败 (commit %s): %s", commitSHA, reason),
				}
			}
			return nil, &PartialJobError{
				Result: map[string]any{
					"committed": false,
					"pushed":    false,
					"commit":    commitSHA,
					"reason":    reason,
				},
				Err: fmt.Errorf("推送失败: %s", reason),
			}
		}

		s.audit("git-push-apply", cfg.Root, gitx.Sanitize(plan.Message), true)
		report(95, "done")
		return map[string]any{
			"committed": committed,
			"pushed":    true,
			"commit":    commitSHA,
			"branch":    plan.Branch,
			"upstream":  plan.Upstream,
			"message":   plan.Message,
			"paths":     plan.Paths,
			"output":    out,
		}, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}
