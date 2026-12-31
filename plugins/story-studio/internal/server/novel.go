package server

import (
	"errors"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type candidate struct {
	proposal service.Proposal
	expires  time.Time
}

type reviews struct {
	sync.Mutex
	entries map[string]candidate
}

func (s *Server) previewNovel(w http.ResponseWriter, r *http.Request) {
	var req service.Request
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, err)
		return
	}
	var stream http.Flusher
	if strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		var ok bool
		stream, ok = startSSE(w)
		if !ok {
			writeErr(w, errors.New("streaming unsupported"))
			return
		}
		req.OnDelta = func(text string) error { return writeSSE(w, stream, "delta", map[string]string{"text": text}) }
	}
	fail := func(err error) {
		if stream != nil {
			_ = writeSSE(w, stream, "error", map[string]string{"message": err.Error()})
			return
		}
		writeErr(w, err)
	}
	id := r.PathValue("id")
	reqCtx := r.Context()
	if stream != nil {
		reqCtx = service.WithRAGMetaCallback(reqCtx, func(meta service.RAGMeta) {
			_ = writeSSE(w, stream, "rag_meta", meta)
		})
	}
	proposal, err := s.svc.Preview(reqCtx, id, req)
	if err != nil {
		fail(err)
		return
	}
	current, err := s.svc.Store.GetNovel(id)
	if err != nil {
		fail(err)
		return
	}
	if current.Project.Revision != req.Revision {
		fail(store.ErrConflict)
		return
	}
	token := ""
	if len(proposal.Chapters)+len(proposal.Remove) > 0 || !reflect.DeepEqual(current.Project, proposal.Project) {
		token = store.NewID("review") + "_" + store.NewID("key")
		s.reviews.Lock()
		if s.reviews.entries == nil {
			s.reviews.entries = make(map[string]candidate)
		}
		now := time.Now()
		for key, item := range s.reviews.entries {
			if now.After(item.expires) {
				delete(s.reviews.entries, key)
			}
		}
		if len(s.reviews.entries) >= 64 {
			s.reviews.Unlock()
			fail(errors.New("待审阅内容过多，请稍后再试"))
			return
		}
		s.reviews.entries[token] = candidate{proposal, now.Add(15 * time.Minute)}
		s.reviews.Unlock()
	}
	payload := map[string]any{"token": token, "proposal": proposal}
	if stream != nil {
		_ = writeSSE(w, stream, "done", payload)
		return
	}
	writeJSON(w, 200, payload)
}

func (s *Server) applyNovel(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token string `json:"token"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	s.reviews.Lock()
	item, ok := s.reviews.entries[in.Token]
	p := item.proposal
	if !ok || p.Project.ID != r.PathValue("id") || time.Now().After(item.expires) {
		s.reviews.Unlock()
		writeErr(w, store.ErrConflict)
		return
	}
	delete(s.reviews.entries, in.Token)
	s.reviews.Unlock()
	if r.Method == "DELETE" {
		w.WriteHeader(204)
		return
	}
	s.saveChanges(w, p)
}

func (s *Server) saveChanges(w http.ResponseWriter, p service.Proposal) {
	project, chapters, err := s.svc.Store.CommitReviewed(p.Project, p.Chapters, p.Remove, p.Sources)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, model.NovelDetail{Project: project, Chapters: chapters})
}

// Autosave sends the project revision and at most one dirty chapter.
func (s *Server) draftNovel(w http.ResponseWriter, r *http.Request) {
	var in model.NovelDetail
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	if in.Project.ID != r.PathValue("id") || len(in.Chapters) > 1 || len(in.Chapters) == 1 && in.Chapters[0].ID == "" {
		writeErr(w, store.ErrInvalidID)
		return
	}
	s.saveChanges(w, service.Proposal{Project: in.Project, Chapters: in.Chapters})
}

func (s *Server) novelHistory(w http.ResponseWriter, r *http.Request) {
	revisions, err := s.svc.Store.History(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, revisions)
}

func (s *Server) libraryUsage(w http.ResponseWriter, r *http.Request) {
	kind := "characters"
	if strings.HasPrefix(r.URL.Path, "/api/worlds/") {
		kind = "worlds"
	}
	u, err := s.svc.Store.Usage(kind, r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, u)
}

func (s *Server) readChapter(w http.ResponseWriter, r *http.Request) {
	ch, err := s.svc.Store.GetChapter(r.PathValue("id"), r.PathValue("chId"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, ch)
}
