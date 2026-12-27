package server

import (
	"net/http"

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
		Message string                    `json:"message"`
		Context store.AssistantContextRef `json:"context"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	saved, reply, err := s.svc.AssistantTurn(r.Context(), sess, in.Message, in.Context)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session": saved,
		"reply":   reply,
	})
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
