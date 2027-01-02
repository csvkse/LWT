package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"linuxwebtool.local/story-studio/internal/importer"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

const (
	defaultImportPageSize = 100
	maxImportPageSize     = 500
	multipartOverhead     = 1 * 1024 * 1024
)

func (s *Server) importRoutes() {
	s.importMux.HandleFunc("POST /api/novels/import/upload", s.handleImportUpload)
	s.importMux.HandleFunc("GET /api/novels/import/{jobId}", s.handleImportGetJob)
	s.importMux.HandleFunc("GET /api/novels/import/{jobId}/chapters/{idx}", s.handleImportGetChapter)
	s.importMux.HandleFunc("POST /api/novels/import/{jobId}/reparse", s.handleImportReparse)
	s.importMux.HandleFunc("PATCH /api/novels/import/{jobId}/chapters", s.handleImportPatchChapter)
	s.importMux.HandleFunc("POST /api/novels/import/{jobId}/commit", s.handleImportCommit)
	s.importMux.HandleFunc("POST /api/novels/import/{jobId}/enrich", s.handleImportEnrichStart)
	s.importMux.HandleFunc("GET /api/novels/import/{jobId}/enrich", s.handleImportEnrichStatus)
	s.importMux.HandleFunc("POST /api/novels/import/{jobId}/enrich/apply", s.handleImportEnrichApply)
	s.importMux.HandleFunc("POST /api/novels/import/{jobId}/enrich/retry", s.handleImportEnrichRetry)
	s.importMux.HandleFunc("POST /api/novels/import/{jobId}/enrich/cancel", s.handleImportEnrichCancel)
	s.importMux.HandleFunc("DELETE /api/novels/import/{jobId}", s.handleImportDelete)
	s.importMux.HandleFunc("GET /api/novels/import/{jobId}/events", s.handleImportEvents)
}

func writeImportErr(w http.ResponseWriter, err error) {
	var ie *importer.ImportError
	if errors.As(err, &ie) {
		writeJSON(w, ie.HTTPStatus, map[string]any{
			"ok":    false,
			"code":  ie.Code,
			"error": ie.Message,
		})
		return
	}
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"ok":    false,
			"code":  "FILE_TOO_LARGE",
			"error": "上传内容超过体积上限",
		})
		return
	}
	writeErr(w, err)
}

func paginateImportJob(job *model.ImportJob, page, pageSize int) *model.ImportJob {
	if job == nil {
		return nil
	}
	out := *job
	if out.TotalChapters == 0 {
		out.TotalChapters = len(job.Chapters)
	}
	if page <= 0 {
		page = 1
	}
	if pageSize <= 0 {
		pageSize = defaultImportPageSize
	}
	if pageSize > maxImportPageSize {
		pageSize = maxImportPageSize
	}
	start := (page - 1) * pageSize
	if start >= len(job.Chapters) {
		out.Chapters = []model.ImportChapterEntry{}
	} else {
		end := start + pageSize
		if end > len(job.Chapters) {
			end = len(job.Chapters)
		}
		out.Chapters = append([]model.ImportChapterEntry(nil), job.Chapters[start:end]...)
	}
	return &out
}

func (s *Server) handleImportUpload(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		s.handleImportMultipartUpload(w, r)
		return
	}
	s.handleImportPasteUpload(w, r)
}

func (s *Server) handleImportMultipartUpload(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, importer.MaxUploadBytes+multipartOverhead)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		writeImportErr(w, err)
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	file, header, err := r.FormFile("file")
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"code":  "MISSING_FILE",
			"error": "缺少上传文件字段 file",
		})
		return
	}
	defer file.Close()

	if header.Size > importer.MaxUploadBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"ok":    false,
			"code":  "FILE_TOO_LARGE",
			"error": "上传文件超过 30 MiB 限制",
		})
		return
	}

	maxChunkWords, _ := strconv.Atoi(strings.TrimSpace(r.FormValue("max_chunk_words")))
	opts := importer.CreateOptions{
		Filename:      header.Filename,
		Title:         r.FormValue("title"),
		Encoding:      r.FormValue("encoding"),
		SplitStrategy: r.FormValue("split_strategy"),
		CustomRegex:   r.FormValue("custom_regex"),
		MaxChunkWords: maxChunkWords,
		TargetMode:    r.FormValue("target_mode"),
		TargetNovelID: r.FormValue("target_novel_id"),
	}

	job, err := s.importer.CreateFromReader(r.Context(), opts, file)
	if err != nil {
		writeImportErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, paginateImportJob(job, 1, defaultImportPageSize))
}

func (s *Server) handleImportPasteUpload(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()
	r.Body = http.MaxBytesReader(w, r.Body, importer.MaxPasteBytes+multipartOverhead)
	var in struct {
		Text          string `json:"text"`
		Title         string `json:"title"`
		Filename      string `json:"filename"`
		Encoding      string `json:"encoding"`
		SplitStrategy string `json:"split_strategy"`
		CustomRegex   string `json:"custom_regex"`
		MaxChunkWords int    `json:"max_chunk_words"`
		TargetMode    string `json:"target_mode"`
		TargetNovelID string `json:"target_novel_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeImportErr(w, err)
		return
	}
	if strings.TrimSpace(in.Text) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"code":  "EMPTY_TEXT",
			"error": "粘贴文本不能为空",
		})
		return
	}

	opts := importer.CreateOptions{
		Filename:      in.Filename,
		Title:         in.Title,
		Encoding:      in.Encoding,
		SplitStrategy: in.SplitStrategy,
		CustomRegex:   in.CustomRegex,
		MaxChunkWords: in.MaxChunkWords,
		TargetMode:    in.TargetMode,
		TargetNovelID: in.TargetNovelID,
	}
	job, err := s.importer.CreateFromText(r.Context(), opts, in.Text)
	if err != nil {
		writeImportErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, paginateImportJob(job, 1, defaultImportPageSize))
}

func (s *Server) handleImportGetJob(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	pageSize, _ := strconv.Atoi(r.URL.Query().Get("page_size"))
	if page <= 0 {
		page = 1
	}
	if pageSize <= 0 {
		pageSize = defaultImportPageSize
	}
	if pageSize > maxImportPageSize {
		pageSize = maxImportPageSize
	}
	job, err := s.importer.GetJob(r.PathValue("jobId"), page, pageSize)
	if err != nil {
		writeImportErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleImportGetChapter(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	idx, err := strconv.Atoi(r.PathValue("idx"))
	if err != nil || idx < 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"code":  "INVALID_INDEX",
			"error": "无效的章节索引",
		})
		return
	}
	entry, content, err := s.importer.GetChapterContent(r.PathValue("jobId"), idx)
	if err != nil {
		writeImportErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"index":      entry.Index,
		"volume":     entry.Volume,
		"title":      entry.Title,
		"word_count": entry.WordCount,
		"warnings":   entry.Warnings,
		"excluded":   entry.Excluded,
		"content":    content,
		"chapter":    entry,
	})
}

func (s *Server) handleImportReparse(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	var opts importer.ReparseOptions
	if err := decodeJSON(r, &opts); err != nil && !errors.Is(err, io.EOF) {
		writeImportErr(w, err)
		return
	}
	job, err := s.importer.Reparse(r.Context(), r.PathValue("jobId"), opts)
	if err != nil {
		writeImportErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, paginateImportJob(job, 1, defaultImportPageSize))
}

func (s *Server) handleImportPatchChapter(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	var req importer.PatchChapterRequest
	if err := decodeJSON(r, &req); err != nil {
		writeImportErr(w, err)
		return
	}
	job, err := s.importer.PatchChapter(r.PathValue("jobId"), req)
	if err != nil {
		writeImportErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, paginateImportJob(job, 1, defaultImportPageSize))
}

func (s *Server) handleImportCommit(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	jobID := r.PathValue("jobId")
	var in struct {
		TargetMode    string `json:"target_mode"`
		TargetNovelID string `json:"target_novel_id"`
		Title         string `json:"title"`
		Premise       string `json:"premise"`
		StyleGuide    string `json:"style_guide"`
		DedupeByTitle bool   `json:"dedupe_by_title"`
		StartAIEnrich bool   `json:"start_ai_enrich"`
		EnrichRange   string `json:"enrich_range"`
	}
	if err := decodeJSON(r, &in); err != nil && !errors.Is(err, io.EOF) {
		writeImportErr(w, err)
		return
	}

	job, err := s.importer.GetJob(jobID, 0, 0)
	if err != nil {
		writeImportErr(w, err)
		return
	}

	if job.Status == model.ImportStatusCommitted && job.CommittedNovelID != "" {
		detail, err := s.svc.Store.GetNovelMeta(job.CommittedNovelID)
		if err != nil {
			writeImportErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, store.ImportBatchResult{
			Novel:      detail.Project,
			Idempotent: true,
		})
		return
	}
	if job.Status != model.ImportStatusPreviewReady {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"code":  "INVALID_STATE",
			"error": "当前导入任务状态不可提交: " + job.Status,
		})
		return
	}

	targetMode := strings.TrimSpace(in.TargetMode)
	if targetMode == "" {
		targetMode = job.TargetMode
	}
	if targetMode == "" {
		targetMode = "create_new"
	}
	targetNovelID := strings.TrimSpace(in.TargetNovelID)
	if targetNovelID == "" {
		targetNovelID = job.TargetNovelID
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = job.Title
	}
	premise := in.Premise
	if premise == "" {
		premise = job.Premise
	}

	idempKey := importer.ComputeIdempotencyKey(job, targetNovelID)
	res, err := s.svc.Store.CommitImportBatch(store.ImportBatchRequest{
		TargetMode:     targetMode,
		TargetNovelID:  targetNovelID,
		Title:          title,
		Premise:        premise,
		StyleGuide:     in.StyleGuide,
		IdempotencyKey: idempKey,
		DedupeByTitle:  in.DedupeByTitle,
		IterChapters: func(fn func(store.ImportChapterInput) error) error {
			return s.importer.IterIncludedChapters(jobID, func(entry model.ImportChapterEntry, content string) error {
				return fn(store.ImportChapterInput{
					Volume:    entry.Volume,
					Title:     entry.Title,
					ContentMD: content,
				})
			})
		},
	})
	if err != nil {
		writeImportErr(w, err)
		return
	}
	_ = s.importer.MarkCommitted(jobID, res.Novel.ID)
	if in.StartAIEnrich && s.svc != nil {
		enrichJob, enrichErr := s.svc.StartImportEnrich(context.Background(), service.StartImportEnrichRequest{
			ImportJobID:  jobID,
			NovelID:      res.Novel.ID,
			ChapterRange: in.EnrichRange,
		})
		if enrichErr == nil {
			writeJSON(w, http.StatusOK, struct {
				store.ImportBatchResult
				EnrichJob *service.ImportEnrichJob `json:"enrich_job,omitempty"`
			}{
				ImportBatchResult: res,
				EnrichJob:         enrichJob,
			})
			return
		}
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) resolveImportEnrichTarget(jobID string) (novelID string, err error) {
	if s.importer == nil {
		return "", errors.New("importer not initialized")
	}
	job, err := s.importer.GetJob(jobID, 1, 1)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(job.CommittedNovelID) == "" {
		return "", &importer.ImportError{
			HTTPStatus: http.StatusBadRequest,
			Code:       "NOT_COMMITTED",
			Message:    "请先完成导入提交，再启动 AI 逆向解析",
		}
	}
	return job.CommittedNovelID, nil
}

func (s *Server) handleImportEnrichStart(w http.ResponseWriter, r *http.Request) {
	if s.svc == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "service not initialized"})
		return
	}
	jobID := r.PathValue("jobId")
	var req service.StartImportEnrichRequest
	if err := decodeJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
		writeImportErr(w, err)
		return
	}
	if strings.TrimSpace(req.NovelID) == "" {
		novelID, err := s.resolveImportEnrichTarget(jobID)
		if err != nil {
			writeImportErr(w, err)
			return
		}
		req.NovelID = novelID
	}
	req.ImportJobID = jobID
	enrichJob, err := s.svc.StartImportEnrich(r.Context(), req)
	if err != nil {
		writeRewriteErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, enrichJob)
}

func (s *Server) handleImportEnrichStatus(w http.ResponseWriter, r *http.Request) {
	if s.svc == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "service not initialized"})
		return
	}
	jobID := r.PathValue("jobId")
	enrichID := strings.TrimSpace(r.URL.Query().Get("enrich_id"))
	novelID := strings.TrimSpace(r.URL.Query().Get("novel_id"))
	if novelID == "" && s.importer != nil {
		if j, err := s.importer.GetJob(jobID, 1, 1); err == nil {
			novelID = j.CommittedNovelID
		}
	}
	enrichJob, err := s.svc.GetImportEnrichJob(enrichID, jobID, novelID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeJSON(w, http.StatusOK, map[string]any{
				"status": "idle",
				"exists": false,
			})
			return
		}
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, enrichJob)
}

func (s *Server) handleImportEnrichApply(w http.ResponseWriter, r *http.Request) {
	if s.svc == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "service not initialized"})
		return
	}
	jobID := r.PathValue("jobId")
	var in struct {
		EnrichID string `json:"enrich_id,omitempty"`
		service.ApplyImportEnrichRequest
	}
	if err := decodeJSON(r, &in); err != nil && !errors.Is(err, io.EOF) {
		writeImportErr(w, err)
		return
	}
	enrichID := strings.TrimSpace(in.EnrichID)
	if enrichID == "" {
		novelID := ""
		if s.importer != nil {
			if j, err := s.importer.GetJob(jobID, 1, 1); err == nil {
				novelID = j.CommittedNovelID
			}
		}
		found, err := s.svc.GetImportEnrichJob("", jobID, novelID)
		if err != nil {
			writeErr(w, err)
			return
		}
		enrichID = found.ID
	}
	res, err := s.svc.ApplyImportEnrich(enrichID, in.ApplyImportEnrichRequest)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleImportEnrichRetry(w http.ResponseWriter, r *http.Request) {
	if s.svc == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "service not initialized"})
		return
	}
	jobID := r.PathValue("jobId")
	enrichID := strings.TrimSpace(r.URL.Query().Get("enrich_id"))
	if enrichID == "" {
		novelID := ""
		if s.importer != nil {
			if j, err := s.importer.GetJob(jobID, 1, 1); err == nil {
				novelID = j.CommittedNovelID
			}
		}
		found, err := s.svc.GetImportEnrichJob("", jobID, novelID)
		if err != nil {
			writeErr(w, err)
			return
		}
		enrichID = found.ID
	}
	job, err := s.svc.RetryImportEnrich(enrichID)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, job)
}

func (s *Server) handleImportEnrichCancel(w http.ResponseWriter, r *http.Request) {
	if s.svc == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "service not initialized"})
		return
	}
	jobID := r.PathValue("jobId")
	enrichID := strings.TrimSpace(r.URL.Query().Get("enrich_id"))
	if enrichID == "" {
		novelID := ""
		if s.importer != nil {
			if j, err := s.importer.GetJob(jobID, 1, 1); err == nil {
				novelID = j.CommittedNovelID
			}
		}
		found, err := s.svc.GetImportEnrichJob("", jobID, novelID)
		if err != nil {
			writeErr(w, err)
			return
		}
		enrichID = found.ID
	}
	job, err := s.svc.CancelImportEnrich(enrichID)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleImportDelete(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	if err := s.importer.DeleteJob(r.PathValue("jobId")); err != nil {
		writeImportErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleImportEvents(w http.ResponseWriter, r *http.Request) {
	if s.importer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "importer not initialized"})
		return
	}
	job, err := s.importer.GetJob(r.PathValue("jobId"), 1, 1)
	if err != nil {
		writeImportErr(w, err)
		return
	}
	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}
	_ = writeSSE(w, flusher, "progress", map[string]any{
		"job_id":         job.ID,
		"status":         job.Status,
		"total_chapters": job.TotalChapters,
		"total_words":    job.TotalWords,
	})
	_ = writeSSE(w, flusher, "done", map[string]any{
		"job_id":             job.ID,
		"status":             job.Status,
		"committed_novel_id": job.CommittedNovelID,
	})
}
