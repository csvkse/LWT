package server

import (
	"errors"
	"io"
	"net/http"

	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/service"
)

func (s *Server) handleRAGStatus(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	st := s.svc.RAGStatus(r.Context(), refresh)
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleRAGSources(w http.ResponseWriter, r *http.Request) {
	sources, err := s.svc.RAGSources(r.Context())
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":      false,
			"sources": []rag.Source{},
			"error":   err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok":      true,
		"sources": sources,
	})
}

func (s *Server) handleRAGSearch(w http.ResponseWriter, r *http.Request) {
	var req rag.SearchRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, err)
		return
	}
	resp := s.svc.RAGSearch(r.Context(), req)
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) novelMemory(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Token string `json:"token"`
	}
	if r.Method == "POST" {
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, err)
			return
		}
	}
	m, err := s.svc.Store.Memory(r.PathValue("id"), body.Token)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, m)
}

func (s *Server) handleNovelMemoryQuickSetup(w http.ResponseWriter, r *http.Request) {
	var req service.QuickSetupMemoryRequest
	if err := decodeJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
		writeErr(w, err)
		return
	}
	res, err := s.svc.QuickSetupMemory(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleNovelMemorySettings(w http.ResponseWriter, r *http.Request) {
	var req service.MemorySettingsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, err)
		return
	}
	res, err := s.svc.UpdateMemorySettings(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
