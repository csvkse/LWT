package store

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

const restartInterruptReason = "服务重启中断，可点击继续"

func (s *Store) rewriteJobsDir(novelID string) string {
	return filepath.Join(s.bookDir(novelID), ".story-studio", "jobs")
}

func (s *Store) rewriteJobDir(novelID, jobID string) string {
	return filepath.Join(s.rewriteJobsDir(novelID), jobID)
}

func (s *Store) rewriteJobFile(novelID, jobID string) string {
	return filepath.Join(s.rewriteJobDir(novelID, jobID), "job.json")
}

func (s *Store) rewriteCandidateFile(novelID, jobID, chapterID string) string {
	return filepath.Join(s.rewriteJobDir(novelID, jobID), "cand_"+chapterID+".md")
}

func (s *Store) rewriteBaselineFile(novelID, jobID, chapterID string) string {
	return filepath.Join(s.rewriteJobDir(novelID, jobID), "base_"+chapterID+".md")
}

// recoverRewriteJobs converts any orphaned running/queued batch rewrite jobs
// left behind by an unclean process exit into a recoverable paused_on_error state,
// preserving all already-generated chapter candidates on disk.
func (s *Store) recoverRewriteJobs(novelID string) error {
	if err := validateID(novelID); err != nil {
		return err
	}
	jobsDir := s.rewriteJobsDir(novelID)
	entries, err := os.ReadDir(jobsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	now := time.Now().UTC()
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") || validateID(e.Name()) != nil {
			continue
		}
		jobPath := filepath.Join(jobsDir, e.Name(), "job.json")
		var job model.RewriteJob
		if err := readJSON(jobPath, &job); err != nil {
			if errors.Is(err, ErrNotFound) {
				continue
			}
			return err
		}
		if job.Status != model.RewriteStatusRunning && job.Status != model.RewriteStatusQueued {
			continue
		}
		job.Status = model.RewriteStatusPausedOnError
		if strings.TrimSpace(job.Error) == "" {
			job.Error = restartInterruptReason
		}
		for i := range job.Items {
			if job.Items[i].Status == model.RewriteItemGenerating {
				job.Items[i].Status = model.RewriteItemPending
			}
		}
		job.UpdatedAt = now
		if err := writeJSON(jobPath, job, 0o600); err != nil {
			return err
		}
	}
	return nil
}

// SaveRewriteJob atomically persists a RewriteJob under
// <stateDir>/novels/<novelId>/.story-studio/jobs/<jobId>/job.json.
func (s *Store) SaveRewriteJob(job model.RewriteJob) (model.RewriteJob, error) {
	if err := validateID(job.NovelID); err != nil {
		return model.RewriteJob{}, err
	}
	if job.ID == "" {
		job.ID = NewID("rwjob")
	}
	if err := validateID(job.ID); err != nil {
		return model.RewriteJob{}, err
	}
	now := time.Now().UTC()
	if job.CreatedAt.IsZero() {
		job.CreatedAt = now
	}
	job.UpdatedAt = now
	if job.Items == nil {
		job.Items = []model.RewriteChapterItem{}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := writeJSON(s.rewriteJobFile(job.NovelID, job.ID), job, 0o600); err != nil {
		return model.RewriteJob{}, err
	}
	return job, nil
}

// GetRewriteJob loads one persisted RewriteJob by novel and job ID.
func (s *Store) GetRewriteJob(novelID, jobID string) (model.RewriteJob, error) {
	if err := validateID(novelID); err != nil {
		return model.RewriteJob{}, err
	}
	if err := validateID(jobID); err != nil {
		return model.RewriteJob{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var job model.RewriteJob
	if err := readJSON(s.rewriteJobFile(novelID, jobID), &job); err != nil {
		return model.RewriteJob{}, err
	}
	return job, nil
}

// ListRewriteJobs returns rewrite jobs for a novel sorted newest-first.
// When limit > 0, at most limit jobs are returned.
func (s *Store) ListRewriteJobs(novelID string, limit int) ([]model.RewriteJob, error) {
	if err := validateID(novelID); err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	jobsDir := s.rewriteJobsDir(novelID)
	entries, err := os.ReadDir(jobsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []model.RewriteJob{}, nil
		}
		return nil, err
	}
	out := make([]model.RewriteJob, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") || validateID(e.Name()) != nil {
			continue
		}
		var job model.RewriteJob
		if err := readJSON(filepath.Join(jobsDir, e.Name(), "job.json"), &job); err == nil {
			out = append(out, job)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].UpdatedAt.After(out[j].UpdatedAt)
		}
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// DeleteRewriteJob removes a persisted RewriteJob directory and all candidate files.
func (s *Store) DeleteRewriteJob(novelID, jobID string) error {
	if err := validateID(novelID); err != nil {
		return err
	}
	if err := validateID(jobID); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir := s.rewriteJobDir(novelID, jobID)
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return os.RemoveAll(dir)
}

// SaveRewriteCandidate atomically writes a chapter's rewritten candidate body
// inside the isolated .story-studio/jobs/<jobId>/ directory.
func (s *Store) SaveRewriteCandidate(novelID, jobID, chapterID, content string) error {
	if err := validateID(novelID); err != nil {
		return err
	}
	if err := validateID(jobID); err != nil {
		return err
	}
	if err := validateID(chapterID); err != nil {
		return err
	}
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeAtomic(s.rewriteCandidateFile(novelID, jobID, chapterID), []byte(normalized), 0o600)
}

// GetRewriteCandidate reads a chapter's persisted rewritten candidate body.
func (s *Store) GetRewriteCandidate(novelID, jobID, chapterID string) (string, error) {
	if err := validateID(novelID); err != nil {
		return "", err
	}
	if err := validateID(jobID); err != nil {
		return "", err
	}
	if err := validateID(chapterID); err != nil {
		return "", err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	b, err := os.ReadFile(s.rewriteCandidateFile(novelID, jobID, chapterID))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	return string(b), nil
}

// SaveRewriteBaseline snapshots a chapter's original body at job creation time
// so 3-way conflict comparison always retains the exact pre-rewrite baseline.
func (s *Store) SaveRewriteBaseline(novelID, jobID, chapterID, content string) error {
	if err := validateID(novelID); err != nil {
		return err
	}
	if err := validateID(jobID); err != nil {
		return err
	}
	if err := validateID(chapterID); err != nil {
		return err
	}
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeAtomic(s.rewriteBaselineFile(novelID, jobID, chapterID), []byte(normalized), 0o600)
}

// GetRewriteBaseline reads a chapter's snapshotted baseline body for a job.
func (s *Store) GetRewriteBaseline(novelID, jobID, chapterID string) (string, error) {
	if err := validateID(novelID); err != nil {
		return "", err
	}
	if err := validateID(jobID); err != nil {
		return "", err
	}
	if err := validateID(chapterID); err != nil {
		return "", err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	b, err := os.ReadFile(s.rewriteBaselineFile(novelID, jobID, chapterID))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	return string(b), nil
}
