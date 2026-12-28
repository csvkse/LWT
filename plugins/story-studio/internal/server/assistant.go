package server

import (
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"

	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func (s *Server) handleListAssistantSessions(w http.ResponseWriter, _ *http.Request) {
	items, err := s.svc.Store.ListAssistantSessions()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) handleCreateAssistantSession(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Title   string                    `json:"title"`
		Context store.AssistantContextRef `json:"context"`
	}
	_ = decodeJSON(r, &in)
	saved, err := s.svc.Store.SaveAssistantSession(store.AssistantSession{
		Title:   in.Title,
		Context: in.Context,
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleGetAssistantSession(w http.ResponseWriter, r *http.Request) {
	sess, err := s.svc.Store.GetAssistantSession(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleDeleteAssistantSession(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.DeleteAssistantSession(r.PathValue("id")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAssistantMessage(w http.ResponseWriter, r *http.Request) {
	sess, err := s.svc.Store.GetAssistantSession(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	var in struct {
		Message       string                    `json:"message"`
		Context       store.AssistantContextRef `json:"context"`
		AttachmentIDs []string                  `json:"attachment_ids,omitempty"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	var stream http.Flusher
	var cb service.AssistantStreamCallbacks
	if strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		var ok bool
		stream, ok = startSSE(w)
		if !ok {
			writeErr(w, errors.New("streaming unsupported"))
			return
		}
		cb.OnDelta = func(text string) error { return writeSSE(w, stream, "delta", map[string]string{"text": text}) }
		cb.OnStatus = func(text string) error { return writeSSE(w, stream, "status", map[string]string{"text": text}) }
	}
	saved, reply, err := s.svc.AssistantTurnStream(r.Context(), sess, in.Message, in.Context, in.AttachmentIDs, cb)
	if err != nil {
		if stream != nil {
			_ = writeSSE(w, stream, "error", map[string]string{"message": err.Error()})
			return
		}
		writeErr(w, err)
		return
	}
	payload := map[string]any{
		"session": saved,
		"reply":   reply,
	}
	if stream != nil {
		_ = writeSSE(w, stream, "done", payload)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleApplyAssistantChanges(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token       string   `json:"token"`
		SelectedIDs []string `json:"selected_ids"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	saved, applied, err := s.svc.ApplyAssistantChanges(r.PathValue("id"), in.Token, in.SelectedIDs)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session": saved,
		"applied": applied,
	})
}

func (s *Server) handleAssistantUsage(w http.ResponseWriter, r *http.Request) {
	sess, err := s.svc.Store.GetAssistantSession(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	u := s.svc.EstimateSessionUsage(sess)
	writeJSON(w, http.StatusOK, u)
}

func (s *Server) handleCompactAssistantSession(w http.ResponseWriter, r *http.Request) {
	sess, err := s.svc.Store.GetAssistantSession(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	var in struct {
		Instruction string `json:"instruction"`
	}
	_ = decodeJSON(r, &in)
	saved, before, after, err := s.svc.CompactAssistantSession(r.Context(), sess, in.Instruction)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session":       saved,
		"before_tokens": before,
		"after_tokens":  after,
	})
}

func (s *Server) handleUploadAssistantFile(w http.ResponseWriter, r *http.Request) {
	cfg, _ := s.svc.Store.GetSettings()
	cfg.NormalizeAgentSettings()
	maxBytes := int64(cfg.AgentMaxUploadMB) << 20
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes+65536)
	if err := r.ParseMultipartForm(maxBytes); err != nil {
		writeErr(w, errors.New("invalid: 文件超过大小限制或表单格式错误"))
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeErr(w, errors.New("invalid: 缺少 file 字段"))
		return
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		writeErr(w, err)
		return
	}
	if int64(len(data)) > maxBytes {
		writeErr(w, errors.New("invalid: 文件体积超过设定上限"))
		return
	}
	name := filepath.Base(header.Filename)
	ext := strings.ToLower(filepath.Ext(name))
	mime := strings.ToLower(header.Header.Get("Content-Type"))
	kind := ""
	estTokens := 0
	switch {
	case strings.HasPrefix(mime, "image/") || ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".webp":
		kind = "image"
		if mime == "" || mime == "application/octet-stream" {
			mime = "image/webp"
		}
		estTokens = 768
	case ext == ".txt" || ext == ".md" || ext == ".json" || ext == ".csv" || strings.HasPrefix(mime, "text/"):
		kind = "text"
		if mime == "" {
			mime = "text/plain; charset=utf-8"
		}
		estTokens = service.EstimateTokens(string(data))
	default:
		writeErr(w, errors.New("invalid: 仅支持图片(png/jpg/webp)及文本文件(md/txt/json/csv)"))
		return
	}
	meta, err := s.svc.Store.SaveAssistantUpload(store.AssistantAttachment{
		Kind:      kind,
		Name:      name,
		Mime:      mime,
		EstTokens: estTokens,
	}, data)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleGetAssistantUpload(w http.ResponseWriter, r *http.Request) {
	attID := r.PathValue("attId")
	meta, data, err := s.svc.Store.GetAssistantUpload(attID)
	if err != nil {
		writeErr(w, err)
		return
	}
	if meta.Mime != "" {
		w.Header().Set("Content-Type", meta.Mime)
	}
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}
