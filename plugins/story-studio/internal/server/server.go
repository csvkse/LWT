package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"strings"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

const maxBodyBytes = 2 * 1024 * 1024

// Options configures the HTTP server.
type Options struct {
	UI      fs.FS
	Presets fs.FS
	Logger  *log.Logger
}

// Server exposes REST + SSE endpoints and embedded UI assets.
type Server struct {
	reviews   reviews
	rpReviews rpReviews
	svc       *service.Service
	ui      fs.FS
	presets fs.FS
	logger  *log.Logger
	mux     *http.ServeMux
}

// New constructs a Server.
func New(svc *service.Service, opts Options) *Server {
	s := &Server{
		svc:     svc,
		ui:      opts.UI,
		presets: opts.Presets,
		logger:  opts.Logger,
		mux:     http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/settings", s.handleGetSettings)
	s.mux.HandleFunc("PUT /api/settings", s.handlePutSettings)
	s.mux.HandleFunc("PUT /api/credential", s.handlePutCredential)
	s.mux.HandleFunc("GET /api/models", s.handleListModels)
	s.mux.HandleFunc("GET /api/presets", s.handleListPresets)
	s.mux.HandleFunc("GET /api/presets/custom", s.handleListUserPresets)
	s.mux.HandleFunc("POST /api/presets", s.handleSaveUserPreset)
	s.mux.HandleFunc("PUT /api/presets/{id}", s.handleSaveUserPreset)
	s.mux.HandleFunc("DELETE /api/presets/{id}", s.handleDeleteUserPreset)

	// Trash / Soft-Delete
	s.mux.HandleFunc("GET /api/trash", s.handleListTrash)
	s.mux.HandleFunc("POST /api/trash/{id}/restore", s.handleRestoreTrash)
	s.mux.HandleFunc("DELETE /api/trash/{id}", s.handlePurgeTrash)

	// Worlds & Lorebook
	s.mux.HandleFunc("GET /api/characters/{id}/usage", s.libraryUsage)
	s.mux.HandleFunc("GET /api/worlds/{id}/usage", s.libraryUsage)
	s.mux.HandleFunc("GET /api/worlds", s.handleListWorlds)
	s.mux.HandleFunc("POST /api/worlds", s.handleSaveWorld)
	s.mux.HandleFunc("GET /api/worlds/{id}", s.handleGetWorld)
	s.mux.HandleFunc("PUT /api/worlds/{id}", s.handleUpdateWorld)
	s.mux.HandleFunc("POST /api/worlds/{id}/archive", s.handleArchiveWorld)
	s.mux.HandleFunc("DELETE /api/worlds/{id}", s.handleDeleteWorld)

	// Characters & Card V2
	s.mux.HandleFunc("GET /api/characters", s.handleListCharacters)
	s.mux.HandleFunc("POST /api/characters", s.handleSaveCharacter)
	s.mux.HandleFunc("GET /api/characters/{id}", s.handleGetCharacter)
	s.mux.HandleFunc("PUT /api/characters/{id}", s.handleUpdateCharacter)
	s.mux.HandleFunc("POST /api/characters/{id}/clone", s.handleCloneCharacter)
	s.mux.HandleFunc("POST /api/characters/{id}/archive", s.handleArchiveCharacter)
	s.mux.HandleFunc("DELETE /api/characters/{id}", s.handleDeleteCharacter)
	s.mux.HandleFunc("POST /api/characters/import-v2", s.handleImportCardV2)
	s.mux.HandleFunc("POST /api/characters/import-v2-png", s.handleImportCardV2PNG)
	s.mux.HandleFunc("GET /api/characters/{id}/export-v2", s.handleExportCardV2)
	s.mux.HandleFunc("POST /api/characters/{id}/enrich", s.handleEnrichCharacter)

	// Roleplay
	s.mux.HandleFunc("POST /api/rp/sessions/preview", s.handlePreviewRPFromNovel)
	s.mux.HandleFunc("POST /api/rp/sessions/apply", s.handleApplyRPFromNovel)
	s.mux.HandleFunc("GET /api/rp/sessions/{id}/cast", s.handleGetRPCast)
	s.mux.HandleFunc("GET /api/rp/sessions", s.handleListRPSessions)
	s.mux.HandleFunc("POST /api/rp/sessions", s.handleCreateRPSession)
	s.mux.HandleFunc("GET /api/rp/sessions/{id}", s.handleGetRPSession)
	s.mux.HandleFunc("PUT /api/rp/sessions/{id}", s.handleUpdateRPSession)
	s.mux.HandleFunc("DELETE /api/rp/sessions/{id}", s.handleDeleteRPSession)
	s.mux.HandleFunc("POST /api/rp/sessions/{id}/trash", s.handleTrashRPSession)
	s.mux.HandleFunc("DELETE /api/rp/sessions/{id}/turns/{turnId}/candidates/{idx}", s.handleDeleteRPCandidate)
	s.mux.HandleFunc("POST /api/rp/sessions/{id}/messages", s.handleSendRPMessage)
	s.mux.HandleFunc("POST /api/rp/sessions/{id}/twist", s.handleTriggerRPTwist)
	s.mux.HandleFunc("POST /api/rp/sessions/{id}/turns/{turnId}/regenerate", s.handleRegenerateRPTurn)
	s.mux.HandleFunc("PATCH /api/rp/sessions/{id}/turns/{turnId}", s.handlePatchRPTurn)
	s.mux.HandleFunc("DELETE /api/rp/sessions/{id}/turns/{turnId}", s.handleDeleteRPTurn)
	s.mux.HandleFunc("POST /api/rp/sessions/{id}/branch", s.handleBranchRPSession)
	s.mux.HandleFunc("POST /api/rp/sessions/{id}/summarize", s.handleSummarizeRPSession)

	// Novel Studio
	s.mux.HandleFunc("GET /api/novels/{id}/cast", s.handleGetNovelCast)
	s.mux.HandleFunc("GET /api/novels/{id}/history", s.novelHistory)
	s.mux.HandleFunc("POST /api/novels/{id}/preview", s.previewNovel)
	s.mux.HandleFunc("POST /api/novels/{id}/apply", s.applyNovel)
	s.mux.HandleFunc("DELETE /api/novels/{id}/preview", s.applyNovel)
	s.mux.HandleFunc("PUT /api/novels/{id}/draft", s.draftNovel)
	s.mux.HandleFunc("GET /api/novels", s.handleListNovels)
	s.mux.HandleFunc("POST /api/novels", s.handleSaveNovel)
	s.mux.HandleFunc("GET /api/novels/{id}", s.handleGetNovel)
	s.mux.HandleFunc("PUT /api/novels/{id}", s.handleUpdateNovel)
	s.mux.HandleFunc("DELETE /api/novels/{id}", s.handleDeleteNovel)
	s.mux.HandleFunc("POST /api/novels/{id}/trash", s.handleTrashNovel)
	s.mux.HandleFunc("POST /api/novels/{id}/clone", s.handleCloneNovel)
	s.mux.HandleFunc("POST /api/novels/{id}/outline/generate", s.handleGenerateOutline)
	s.mux.HandleFunc("POST /api/novels/{id}/outline/split", s.handleSplitOutline)
	s.mux.HandleFunc("GET /api/novels/{id}/export", s.handleExportNovel)
	s.mux.HandleFunc("POST /api/novels/{id}/chapters", s.handleSaveChapter)
	s.mux.HandleFunc("PUT /api/novels/{id}/chapters/{chId}", s.handleUpdateChapter)
	s.mux.HandleFunc("DELETE /api/novels/{id}/chapters/{chId}", s.handleDeleteChapter)
	s.mux.HandleFunc("POST /api/novels/{id}/chapters/{chId}/generate", s.handleGenerateChapter)
	s.mux.HandleFunc("POST /api/novels/{id}/chapters/{chId}/rewrite", s.handleRewriteExcerpt)
	s.mux.HandleFunc("POST /api/novels/{id}/chapters/{chId}/summarize", s.handleSummarizeChapter)

	// Unified AI Assistant
	s.mux.HandleFunc("GET /api/assistant/sessions", s.handleListAssistantSessions)
	s.mux.HandleFunc("POST /api/assistant/sessions", s.handleCreateAssistantSession)
	s.mux.HandleFunc("GET /api/assistant/sessions/{id}", s.handleGetAssistantSession)
	s.mux.HandleFunc("DELETE /api/assistant/sessions/{id}", s.handleDeleteAssistantSession)
	s.mux.HandleFunc("POST /api/assistant/sessions/{id}/messages", s.handleAssistantMessage)
	s.mux.HandleFunc("POST /api/assistant/sessions/{id}/apply", s.handleApplyAssistantChanges)

	// TTS interop (local-tts)
	s.mux.HandleFunc("GET /api/tts/status", s.handleTTSStatus)
	s.mux.HandleFunc("POST /api/tts/synthesize", s.handleTTSSynthesize)

	if s.ui != nil {
		fsHandler := http.FileServer(http.FS(s.ui))
		s.mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
			p := r.URL.Path
			if p == "/" || strings.HasSuffix(p, ".html") || strings.HasSuffix(p, ".js") || strings.HasSuffix(p, ".css") {
				w.Header().Set("Cache-Control", "no-cache, must-revalidate")
			}
			fsHandler.ServeHTTP(w, r)
		})
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	code := http.StatusInternalServerError
	switch {
	case errors.Is(err, store.ErrConflict):
		code = http.StatusConflict
	case errors.Is(err, store.ErrNotFound):
		code = http.StatusNotFound
	case errors.Is(err, store.ErrInvalidID):
		code = http.StatusBadRequest
	default:
		if strings.Contains(err.Error(), "invalid") || strings.Contains(err.Error(), "required") {
			code = http.StatusBadRequest
		}
	}
	writeJSON(w, code, map[string]any{"ok": false, "error": err.Error()})
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, maxBodyBytes))
	return dec.Decode(dst)
}

func startSSE(w http.ResponseWriter) (http.Flusher, bool) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		return nil, false
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()
	return flusher, true
}

func writeSSE(w http.ResponseWriter, f http.Flusher, event string, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b); err != nil {
		return err
	}
	f.Flush()
	return nil
}

// --- Handlers ---

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"service": "story-studio",
		"time":    time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleGetSettings(w http.ResponseWriter, _ *http.Request) {
	cfg, err := s.svc.Store.GetSettings()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var in model.Settings
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	saved, err := s.svc.UpdateSettings(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handlePutCredential(w http.ResponseWriter, r *http.Request) {
	var in struct {
		APIKey         *string `json:"api_key"`
		FallbackAPIKey *string `json:"fallback_api_key"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	if in.APIKey != nil {
		if err := s.svc.Store.SaveAPIKey(*in.APIKey); err != nil {
			writeErr(w, err)
			return
		}
	}
	if in.FallbackAPIKey != nil {
		if err := s.svc.Store.SaveFallbackAPIKey(*in.FallbackAPIKey); err != nil {
			writeErr(w, err)
			return
		}
	}
	k1, _ := s.svc.Store.GetAPIKey()
	k2, _ := s.svc.Store.GetFallbackAPIKey()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                   true,
		"has_api_key":          strings.TrimSpace(k1) != "",
		"has_fallback_api_key": strings.TrimSpace(k2) != "",
	})
}

func (s *Server) handleListModels(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.svc.Store.GetSettings()
	if err != nil {
		writeErr(w, err)
		return
	}
	key, _ := s.svc.Store.GetAPIKey()
	type modelLister interface {
		ListModels(ctx interface{ Done() <-chan struct{} }, baseURL, apiKey string) ([]string, error)
	}
	// Use concrete llm.Client if available.
	if cl, ok := s.svc.LLM.(interface {
		ListModels(ctx interface{}, baseURL, apiKey string) ([]string, error)
	}); ok {
		_ = cl
	}
	// Delegate via llm.NewClient() using saved settings.
	models, err := s.svc.ListModels(r.Context(), cfg.BaseURL, key)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "models": models})
}

func (s *Server) handleListPresets(w http.ResponseWriter, _ *http.Request) {
	items := []map[string]any{}
	if s.presets != nil {
		if entries, err := fs.ReadDir(s.presets, "."); err == nil {
			for _, e := range entries {
				if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
					continue
				}
				if b, err := fs.ReadFile(s.presets, e.Name()); err == nil {
					var obj any
					if json.Unmarshal(b, &obj) == nil {
						items = append(items, map[string]any{
							"id":   strings.TrimSuffix(e.Name(), ".json"),
							"name": strings.TrimSuffix(e.Name(), ".json"),
							"data": obj,
						})
					}
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleListWorlds(w http.ResponseWriter, _ *http.Request) {
	items, err := s.svc.Store.ListWorlds()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleSaveWorld(w http.ResponseWriter, r *http.Request) {
	var in model.WorldBible
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	saved, err := s.svc.Store.SaveWorld(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleGetWorld(w http.ResponseWriter, r *http.Request) {
	item, err := s.svc.Store.GetWorld(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleUpdateWorld(w http.ResponseWriter, r *http.Request) {
	var in model.WorldBible
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	in.ID = r.PathValue("id")
	saved, err := s.svc.Store.SaveWorld(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteWorld(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.DeleteWorld(r.PathValue("id")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListCharacters(w http.ResponseWriter, _ *http.Request) {
	items, err := s.svc.Store.ListCharacters()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleSaveCharacter(w http.ResponseWriter, r *http.Request) {
	var in model.CharacterCard
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	saved, err := s.svc.Store.SaveCharacter(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleGetCharacter(w http.ResponseWriter, r *http.Request) {
	item, err := s.svc.Store.GetCharacter(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleUpdateCharacter(w http.ResponseWriter, r *http.Request) {
	var in model.CharacterCard
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	in.ID = r.PathValue("id")
	saved, err := s.svc.Store.SaveCharacter(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteCharacter(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.DeleteCharacter(r.PathValue("id")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleImportCardV2(w http.ResponseWriter, r *http.Request) {
	var in struct {
		WorldID string                  `json:"world_id"`
		Card    model.SillyTavernCardV2 `json:"card"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	saved, err := s.svc.ImportCardV2(in.Card, in.WorldID)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleExportCardV2(w http.ResponseWriter, r *http.Request) {
	v2, err := s.svc.ExportCardV2(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, v2)
}

func (s *Server) handleEnrichCharacter(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Presets           []string `json:"presets"`
		CustomInstruction string   `json:"custom_instruction"`
	}
	if r.Body != nil {
		_ = decodeJSON(r, &in)
	}
	c, err := s.svc.EnrichCharacter(r.Context(), r.PathValue("id"), in.Presets, in.CustomInstruction)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleListRPSessions(w http.ResponseWriter, _ *http.Request) {
	items, err := s.svc.Store.ListRPSessions()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateRPSession(w http.ResponseWriter, r *http.Request) {
	var in model.RPSession
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	if in.ID != "" {
		writeErr(w, store.ErrInvalidID)
		return
	}
	detail, err := s.svc.CreateRPSession(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleGetRPSession(w http.ResponseWriter, r *http.Request) {
	detail, err := s.svc.Store.GetRPSession(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleUpdateRPSession(w http.ResponseWriter, r *http.Request) {
	var in model.RPSession
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	in.ID = r.PathValue("id")
	if _, err := s.svc.Store.GetRPSession(in.ID); err != nil {
		writeErr(w, err)
		return
	}
	saved, err := s.svc.Store.SaveRPSession(in, nil)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteRPSession(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.DeleteRPSession(r.PathValue("id")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleSendRPMessage(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Content      string `json:"content"`
		SpeakerID    string `json:"speaker_id"`
		LengthPreset string `json:"length_preset"`
		StylePreset  string `json:"style_preset"`
		MsgType      string `json:"msg_type"`
		Model        string `json:"model"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}
	turn, err := s.svc.SendRPMessage(r.Context(), r.PathValue("id"), in.Content, in.SpeakerID, in.LengthPreset, in.StylePreset, in.MsgType, in.Model, func(chunk string) error {
		return writeSSE(w, flusher, "delta", map[string]string{"text": chunk})
	})
	if err != nil {
		_ = writeSSE(w, flusher, "error", map[string]any{"message": err.Error(), "turn": turn})
		return
	}
	_ = writeSSE(w, flusher, "done", map[string]any{"turn": turn})
}

func (s *Server) handleTriggerRPTwist(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SpeakerID    string `json:"speaker_id"`
		LengthPreset string `json:"length_preset"`
		StylePreset  string `json:"style_preset"`
		Model        string `json:"model"`
	}
	_ = decodeJSON(r, &in)
	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}
	turn, err := s.svc.TriggerRPTwist(
		r.Context(), r.PathValue("id"), in.SpeakerID, in.LengthPreset, in.StylePreset, in.Model,
		func(twistTurn model.RPTurn) error {
			return writeSSE(w, flusher, "twist", map[string]any{"turn": twistTurn})
		},
		func(chunk string) error {
			return writeSSE(w, flusher, "delta", map[string]string{"text": chunk})
		},
	)
	if err != nil {
		_ = writeSSE(w, flusher, "error", map[string]any{"message": err.Error(), "turn": turn})
		return
	}
	_ = writeSSE(w, flusher, "done", map[string]any{"turn": turn})
}

func (s *Server) handleRegenerateRPTurn(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SpeakerID    string `json:"speaker_id"`
		LengthPreset string `json:"length_preset"`
		StylePreset  string `json:"style_preset"`
		Model        string `json:"model"`
	}
	_ = decodeJSON(r, &in)
	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}
	turn, err := s.svc.RegenerateRPTurn(r.Context(), r.PathValue("id"), r.PathValue("turnId"), in.SpeakerID, in.LengthPreset, in.StylePreset, in.Model, func(chunk string) error {
		return writeSSE(w, flusher, "delta", map[string]string{"text": chunk})
	})
	if err != nil {
		_ = writeSSE(w, flusher, "error", map[string]any{"message": err.Error(), "turn": turn})
		return
	}
	_ = writeSSE(w, flusher, "done", map[string]any{"turn": turn})
}

func (s *Server) handleDeleteRPTurn(w http.ResponseWriter, r *http.Request) {
	detail, err := s.svc.DeleteRPTurnFrom(r.PathValue("id"), r.PathValue("turnId"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleBranchRPSession(w http.ResponseWriter, r *http.Request) {
	var in struct {
		TurnID string `json:"turn_id"`
		Title  string `json:"title"`
	}
	if r.Body != nil {
		_ = decodeJSON(r, &in)
	}
	detail, err := s.svc.BranchRPSession(r.PathValue("id"), in.TurnID, in.Title)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, detail)
}

func (s *Server) handlePatchRPTurn(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ActiveCandidateIdx *int    `json:"active_candidate_idx"`
		Content            *string `json:"content"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	turn, err := s.svc.UpdateRPTurn(r.PathValue("id"), r.PathValue("turnId"), in.ActiveCandidateIdx, in.Content)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, turn)
}

func (s *Server) handleSummarizeRPSession(w http.ResponseWriter, r *http.Request) {
	var in struct {
		KeepRecent    *int   `json:"keep_recent"`
		CustomSummary string `json:"custom_summary"`
	}
	if r.Body != nil {
		_ = decodeJSON(r, &in)
	}
	keepRecent := 4
	if in.KeepRecent != nil {
		keepRecent = *in.KeepRecent
	}
	sess, err := s.svc.CompactRPContext(r.Context(), r.PathValue("id"), keepRecent, in.CustomSummary)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleListNovels(w http.ResponseWriter, _ *http.Request) {
	items, err := s.svc.Store.ListNovels()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleSaveNovel(w http.ResponseWriter, r *http.Request) {
	var in model.NovelProject
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	if in.ID != "" {
		writeErr(w, store.ErrInvalidID)
		return
	}
	saved, err := s.svc.Store.SaveNovel(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleGetNovel(w http.ResponseWriter, r *http.Request) {
	detail, err := s.svc.Store.GetNovel(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleUpdateNovel(w http.ResponseWriter, r *http.Request) {
	var in model.NovelProject
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	in.ID = r.PathValue("id")
	saved, err := s.svc.Store.SaveNovel(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteNovel(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.DeleteNovel(r.PathValue("id")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleGenerateOutline(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Instruction string `json:"instruction"`
	}
	_ = decodeJSON(r, &in)
	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}
	proj, err := s.svc.GenerateNovelOutline(r.Context(), r.PathValue("id"), in.Instruction, func(chunk string) error {
		return writeSSE(w, flusher, "delta", map[string]string{"text": chunk})
	})
	if err != nil {
		_ = writeSSE(w, flusher, "error", map[string]any{"message": err.Error(), "project": proj})
		return
	}
	_ = writeSSE(w, flusher, "done", map[string]any{"project": proj})
}

func (s *Server) handleExportNovel(w http.ResponseWriter, r *http.Request) {
	md, err := s.svc.ExportNovelMarkdown(r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, md)
}

func (s *Server) handleSaveChapter(w http.ResponseWriter, r *http.Request) {
	var in model.NovelChapter
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	in.ProjectID = r.PathValue("id")
	saved, err := s.svc.Store.SaveChapter(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleUpdateChapter(w http.ResponseWriter, r *http.Request) {
	var in model.NovelChapter
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	in.ProjectID = r.PathValue("id")
	in.ID = r.PathValue("chId")
	saved, err := s.svc.Store.SaveChapter(in)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteChapter(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Store.DeleteChapter(r.PathValue("id"), r.PathValue("chId")); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleGenerateChapter(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Mode        string `json:"mode"`
		TargetWords int    `json:"target_words"`
		Instruction string `json:"instruction"`
	}
	_ = decodeJSON(r, &in)
	if in.Mode == "" {
		in.Mode = "generate"
	}
	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}
	ch, err := s.svc.GenerateNovelChapter(r.Context(), r.PathValue("id"), r.PathValue("chId"), in.Mode, in.TargetWords, in.Instruction, func(chunk string) error {
		return writeSSE(w, flusher, "delta", map[string]string{"text": chunk})
	})
	if err != nil {
		_ = writeSSE(w, flusher, "error", map[string]any{"message": err.Error(), "chapter": ch})
		return
	}
	_ = writeSSE(w, flusher, "done", map[string]any{"chapter": ch})
}

func (s *Server) handleSplitOutline(w http.ResponseWriter, r *http.Request) {
	chapters, err := s.svc.SplitNovelOutline(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "chapters": chapters})
}

func (s *Server) handleRewriteExcerpt(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SelectedText string `json:"selected_text"`
		Action       string `json:"action"`
		Instruction  string `json:"instruction"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	flusher, ok := startSSE(w)
	if !ok {
		writeErr(w, errors.New("streaming unsupported"))
		return
	}
	out, err := s.svc.RewriteNovelExcerpt(r.Context(), r.PathValue("id"), r.PathValue("chId"), in.SelectedText, in.Action, in.Instruction, func(chunk string) error {
		return writeSSE(w, flusher, "delta", map[string]string{"text": chunk})
	})
	if err != nil {
		_ = writeSSE(w, flusher, "error", map[string]any{"message": err.Error()})
		return
	}
	_ = writeSSE(w, flusher, "done", map[string]any{"text": out})
}

func (s *Server) handleImportCardV2PNG(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()
	worldID := r.URL.Query().Get("world_id")
	pngBytes, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024))
	if err != nil {
		writeErr(w, err)
		return
	}
	saved, err := s.svc.ImportCardV2PNG(pngBytes, worldID)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleSummarizeChapter(w http.ResponseWriter, r *http.Request) {
	ch, err := s.svc.SummarizeNovelChapter(r.Context(), r.PathValue("id"), r.PathValue("chId"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, ch)
}

func (s *Server) handleTTSStatus(w http.ResponseWriter, r *http.Request) {
	avail := s.svc.TTS != nil && s.svc.TTS.Available(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"available": avail})
}

func (s *Server) handleTTSSynthesize(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Text  string  `json:"text"`
		Voice string  `json:"voice"`
		Speed float64 `json:"speed"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	if s.svc.TTS == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "tts not configured"})
		return
	}
	cfg, _ := s.svc.Store.GetSettings()
	voice := in.Voice
	if voice == "" {
		voice = cfg.TTSVoice
	}
	speed := in.Speed
	if speed <= 0 {
		speed = cfg.TTSSpeed
	}
	audio, ct, err := s.svc.TTS.Synthesize(r.Context(), in.Text, voice, speed)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(audio)
}
