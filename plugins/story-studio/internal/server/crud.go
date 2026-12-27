package server

import (
	"net/http"
	"strconv"

	"linuxwebtool.local/story-studio/internal/store"
)

func (s *Server) handleCloneNovel(w http.ResponseWriter, r *http.Request) {
	cloned, err := s.svc.Store.CloneNovel(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, cloned)
}

func (s *Server) handleTrashNovel(w http.ResponseWriter, r *http.Request) {
	item, err := s.svc.Store.TrashNovel(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleTrashRPSession(w http.ResponseWriter, r *http.Request) {
	item, err := s.svc.Store.TrashRPSession(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleListTrash(w http.ResponseWriter, _ *http.Request) {
	items, err := s.svc.Store.ListTrash()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) handleRestoreTrash(w http.ResponseWriter, r *http.Request) {
	item, err := s.svc.Store.RestoreTrash(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handlePurgeTrash(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.PurgeTrash(r.PathValue("id")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleCloneCharacter(w http.ResponseWriter, r *http.Request) {
	c, err := s.svc.Store.CloneCharacter(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleArchiveCharacter(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Archived bool `json:"archived"`
	}
	_ = decodeJSON(r, &in)
	c, err := s.svc.Store.SetCharacterArchived(r.PathValue("id"), in.Archived)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleArchiveWorld(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Archived bool `json:"archived"`
	}
	_ = decodeJSON(r, &in)
	wb, err := s.svc.Store.SetWorldArchived(r.PathValue("id"), in.Archived)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, wb)
}

func (s *Server) handleDeleteRPCandidate(w http.ResponseWriter, r *http.Request) {
	idx, err := strconv.Atoi(r.PathValue("idx"))
	if err != nil {
		writeErr(w, store.ErrInvalidID)
		return
	}
	detail, err := s.svc.Store.DeleteRPCandidate(r.PathValue("id"), r.PathValue("turnId"), idx)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleSaveUserPreset(w http.ResponseWriter, r *http.Request) {
	var in store.UserPreset
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	if id := r.PathValue("id"); id != "" {
		in.ID = id
	}
	saved, err := s.svc.Store.SaveUserPreset(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteUserPreset(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.DeleteUserPreset(r.PathValue("id")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListUserPresets(w http.ResponseWriter, _ *http.Request) {
	items, err := s.svc.Store.ListUserPresets()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}
