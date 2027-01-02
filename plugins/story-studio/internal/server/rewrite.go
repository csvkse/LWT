package server

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
)

func (s *Server) rewriteJobRoutes() {
	s.mux.HandleFunc("POST /api/novels/{id}/rewrite-jobs", s.handleCreateRewriteJob)
	s.mux.HandleFunc("GET /api/novels/{id}/rewrite-jobs", s.handleListRewriteJobs)
	s.mux.HandleFunc("GET /api/novels/{id}/rewrite-jobs/{jobId}", s.handleGetRewriteJob)
	s.mux.HandleFunc("DELETE /api/novels/{id}/rewrite-jobs/{jobId}", s.handleDeleteRewriteJob)
	s.mux.HandleFunc("GET /api/novels/{id}/rewrite-jobs/{jobId}/events", s.handleRewriteJobEvents)
	s.mux.HandleFunc("GET /api/novels/{id}/rewrite-jobs/{jobId}/chapters/{chId}/diff", s.handleGetRewriteChapterDiff)
	s.mux.HandleFunc("POST /api/novels/{id}/rewrite-jobs/{jobId}/chapters/{chId}/retry", s.handleRetryRewriteChapter)
	s.mux.HandleFunc("POST /api/novels/{id}/rewrite-jobs/{jobId}/apply", s.handleApplyRewriteJob)
	s.mux.HandleFunc("POST /api/novels/{id}/rewrite-jobs/{jobId}/control", s.handleControlRewriteJob)
	s.mux.HandleFunc("POST /api/novels/{id}/rewrite-jobs/{jobId}/pause", s.handlePauseRewriteJob)
	s.mux.HandleFunc("POST /api/novels/{id}/rewrite-jobs/{jobId}/resume", s.handleResumeRewriteJob)
	s.mux.HandleFunc("POST /api/novels/{id}/rewrite-jobs/{jobId}/cancel", s.handleCancelRewriteJob)
}

func writeRewriteErr(w http.ResponseWriter, err error) {
	var conflictErr *service.RewriteConflictError
	if errors.As(err, &conflictErr) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"ok":                false,
			"code":              "REWRITE_CONFLICT",
			"error":             conflictErr.Error(),
			"conflict_chapters": conflictErr.Conflicts,
		})
		return
	}
	var lockErr *service.BookLockConflictError
	if errors.As(err, &lockErr) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"ok":            false,
			"code":          "BOOK_MUTATION_LOCKED",
			"error":         lockErr.Error(),
			"active_job_id": lockErr.ActiveJobID,
		})
		return
	}
	writeErr(w, err)
}

func (s *Server) handleCreateRewriteJob(w http.ResponseWriter, r *http.Request) {
	var req service.CreateRewriteJobRequest
	if err := decodeJSON(r, &req); err != nil {
		writeRewriteErr(w, err)
		return
	}
	job, err := s.svc.CreateRewriteJob(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, job)
}

func (s *Server) handleListRewriteJobs(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	jobs, err := s.svc.ListRewriteJobs(r.PathValue("id"), limit)
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": jobs})
}

func (s *Server) handleGetRewriteJob(w http.ResponseWriter, r *http.Request) {
	job, err := s.svc.GetRewriteJob(r.PathValue("id"), r.PathValue("jobId"))
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleDeleteRewriteJob(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.DeleteRewriteJob(r.PathValue("id"), r.PathValue("jobId")); err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleControlRewriteJob(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action string `json:"action"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeRewriteErr(w, err)
		return
	}
	novelID := r.PathValue("id")
	jobID := r.PathValue("jobId")
	var (
		job model.RewriteJob
		err error
	)
	switch strings.ToLower(strings.TrimSpace(in.Action)) {
	case "pause":
		job, err = s.svc.PauseRewriteJob(novelID, jobID)
	case "resume":
		job, err = s.svc.ResumeRewriteJob(novelID, jobID)
	case "cancel":
		job, err = s.svc.CancelRewriteJob(novelID, jobID)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": "invalid action: must be pause, resume, or cancel",
		})
		return
	}
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handlePauseRewriteJob(w http.ResponseWriter, r *http.Request) {
	job, err := s.svc.PauseRewriteJob(r.PathValue("id"), r.PathValue("jobId"))
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleResumeRewriteJob(w http.ResponseWriter, r *http.Request) {
	job, err := s.svc.ResumeRewriteJob(r.PathValue("id"), r.PathValue("jobId"))
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleCancelRewriteJob(w http.ResponseWriter, r *http.Request) {
	job, err := s.svc.CancelRewriteJob(r.PathValue("id"), r.PathValue("jobId"))
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleRetryRewriteChapter(w http.ResponseWriter, r *http.Request) {
	var req service.RetryRewriteChapterRequest
	if err := decodeJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
		writeRewriteErr(w, err)
		return
	}
	job, err := s.svc.RetryRewriteChapter(r.PathValue("id"), r.PathValue("jobId"), r.PathValue("chId"), req)
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleGetRewriteChapterDiff(w http.ResponseWriter, r *http.Request) {
	diff, err := s.svc.GetRewriteChapterDiff(r.PathValue("id"), r.PathValue("jobId"), r.PathValue("chId"))
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, diff)
}

func (s *Server) handleApplyRewriteJob(w http.ResponseWriter, r *http.Request) {
	var req service.ApplyRewriteJobRequest
	if err := decodeJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
		writeRewriteErr(w, err)
		return
	}
	res, err := s.svc.ApplyRewriteJob(r.PathValue("id"), r.PathValue("jobId"), req)
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRewriteJobEvents(w http.ResponseWriter, r *http.Request) {
	novelID := r.PathValue("id")
	jobID := r.PathValue("jobId")

	// Subscribe before inspecting job state so no transition events are missed.
	ch, unsub := s.svc.SubscribeRewriteJob(jobID)
	defer unsub()

	job, err := s.svc.GetRewriteJob(novelID, jobID)
	if err != nil {
		writeRewriteErr(w, err)
		return
	}

	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}

	if err := writeSSE(w, flusher, "snapshot", job); err != nil {
		return
	}

	// If the worker is already settled, emit the terminal/paused summary event immediately.
	if !s.svc.IsRewriteJobWorkerActive(jobID) {
		switch job.Status {
		case model.RewriteStatusReadyToApply, model.RewriteStatusCompleted:
			_ = writeSSE(w, flusher, "job_done", map[string]any{"job_id": job.ID, "status": job.Status})
			return
		case model.RewriteStatusCancelled:
			_ = writeSSE(w, flusher, "job_cancelled", map[string]any{"job_id": job.ID, "status": job.Status})
			return
		case model.RewriteStatusPaused, model.RewriteStatusPausedForReview, model.RewriteStatusPausedOnError:
			_ = writeSSE(w, flusher, "job_paused", map[string]any{"job_id": job.ID, "status": job.Status, "error": job.Error})
			return
		}
	}

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev := <-ch:
			if err := writeSSE(w, flusher, ev.Event, ev.Data); err != nil {
				return
			}
			switch ev.Event {
			case "job_done", "job_paused", "job_cancelled":
				return
			}
		}
	}
}
