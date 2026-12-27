package server

import (
	"errors"
	"net/http"
	"sync"
	"time"

	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type rpCandidate struct {
	proposal service.RPFromNovelProposal
	expires  time.Time
}

type rpReviews struct {
	sync.Mutex
	entries map[string]rpCandidate
}

func (s *Server) handleGetNovelCast(w http.ResponseWriter, r *http.Request) {
	report, err := s.svc.Store.GetNovelCastReport(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) handleGetRPCast(w http.ResponseWriter, r *http.Request) {
	report, err := s.svc.Store.GetRPCastReport(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) handlePreviewRPFromNovel(w http.ResponseWriter, r *http.Request) {
	var req service.RPFromNovelRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, err)
		return
	}
	prop, err := s.svc.PreviewRPFromNovel(req)
	if err != nil {
		writeErr(w, err)
		return
	}
	token := store.NewID("rpprev") + "_" + store.NewID("key")
	s.rpReviews.Lock()
	if s.rpReviews.entries == nil {
		s.rpReviews.entries = make(map[string]rpCandidate)
	}
	now := time.Now()
	for k, v := range s.rpReviews.entries {
		if now.After(v.expires) {
			delete(s.rpReviews.entries, k)
		}
	}
	if len(s.rpReviews.entries) >= 64 {
		s.rpReviews.Unlock()
		writeErr(w, errors.New("待审阅的试演会话过多，请稍后再试"))
		return
	}
	s.rpReviews.entries[token] = rpCandidate{proposal: prop, expires: now.Add(15 * time.Minute)}
	s.rpReviews.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"token":    token,
		"proposal": prop,
	})
}

func (s *Server) handleApplyRPFromNovel(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token string `json:"token"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	s.rpReviews.Lock()
	item, ok := s.rpReviews.entries[in.Token]
	if !ok || time.Now().After(item.expires) {
		s.rpReviews.Unlock()
		writeErr(w, store.ErrConflict)
		return
	}
	delete(s.rpReviews.entries, in.Token)
	s.rpReviews.Unlock()

	detail, err := s.svc.ApplyRPFromNovel(item.proposal)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}
