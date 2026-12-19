package server

import (
	"crypto/subtle"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"os"
	"strings"

	containerssh "linuxwebtool.local/container-ssh"
	"linuxwebtool.local/container-ssh/internal/model"
	"linuxwebtool.local/container-ssh/internal/sshd"
	"linuxwebtool.local/container-ssh/internal/store"
)

const maxBodyBytes = 64 * 1024

type Server struct {
	store          *store.Store
	mgr            *sshd.Manager
	internalSecret string
	mux            *http.ServeMux
}

func New(stateDir string) (*Server, error) {
	st, err := store.New(stateDir)
	if err != nil {
		return nil, err
	}
	mgr := sshd.NewManager(stateDir)
	s := &Server{
		store:          st,
		mgr:            mgr,
		internalSecret: os.Getenv("LWT_INTERNAL_SECRET"),
		mux:            http.NewServeMux(),
	}
	s.routes()
	return s, nil
}

func (s *Server) Start() {
	cfg := s.store.GetConfig()
	if cfg.AutoStartSshd {
		if err := s.mgr.Start(cfg, s.store.ListKeys()); err != nil {
			s.store.RecordAudit("autostart", err.Error(), false)
		} else {
			s.store.RecordAudit("autostart", "sshd started automatically", true)
		}
	}
}

func (s *Server) Stop() {
	_ = s.mgr.Stop()
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) authorized(r *http.Request) bool {
	if s.internalSecret == "" {
		return true
	}
	got := r.Header.Get("X-LWT-Internal-Secret")
	if got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.internalSecret)) == 1
}

func (s *Server) guard(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authorized(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/v1/status", s.guard(s.handleStatus))
	s.mux.HandleFunc("GET /api/v1/config", s.guard(s.handleGetConfig))
	s.mux.HandleFunc("PUT /api/v1/config", s.guard(s.handlePutConfig))
	s.mux.HandleFunc("POST /api/v1/install", s.guard(s.handleInstall))
	s.mux.HandleFunc("POST /api/v1/start", s.guard(s.handleStart))
	s.mux.HandleFunc("POST /api/v1/stop", s.guard(s.handleStop))
	s.mux.HandleFunc("POST /api/v1/reload", s.guard(s.handleReload))
	s.mux.HandleFunc("GET /api/v1/keys", s.guard(s.handleListKeys))
	s.mux.HandleFunc("POST /api/v1/keys", s.guard(s.handleAddKey))
	s.mux.HandleFunc("DELETE /api/v1/keys/{id}", s.guard(s.handleDeleteKey))
	s.mux.HandleFunc("GET /api/v1/export/ssh-cli", s.guard(s.handleExport))
	s.mux.HandleFunc("GET /api/v1/audit", s.guard(s.handleAudit))
	// Custom action compatibility for plugin platform card
	s.mux.HandleFunc("GET /status", s.guard(s.handleStatus))
	s.mux.HandleFunc("POST /status", s.guard(s.handleStatus))

	uiFS, err := fs.Sub(containerssh.UIAssets, "ui")
	if err == nil {
		s.mux.Handle("GET /", http.FileServer(http.FS(uiFS)))
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "container-ssh"})
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"runtime": s.mgr.Status(),
		"config":  s.store.GetConfig(),
		"keys":    len(s.store.ListKeys()),
	})
}

func (s *Server) handleGetConfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"config":   s.store.GetConfig(),
		"rendered": s.mgr.RenderConfig(s.store.GetConfig()),
	})
}

func (s *Server) handlePutConfig(w http.ResponseWriter, r *http.Request) {
	var raw model.Config
	if err := decodeJSON(r, &raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	cfg, err := sshd.ValidateConfig(raw)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if err := s.store.SetConfig(cfg); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	_ = s.mgr.WriteConfig(cfg)
	s.store.RecordAudit("config.update", "updated sshd config", true)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"config":   cfg,
		"rendered": s.mgr.RenderConfig(cfg),
	})
}

func (s *Server) handleInstall(w http.ResponseWriter, _ *http.Request) {
	job, err := s.mgr.StartInstall()
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.store.RecordAudit("sshd.install", "started "+job.Manager+" install "+job.ID, true)
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "job": job})
}

func (s *Server) handleStart(w http.ResponseWriter, _ *http.Request) {
	if err := s.mgr.Start(s.store.GetConfig(), s.store.ListKeys()); err != nil {
		s.store.RecordAudit("sshd.start", err.Error(), false)
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.store.RecordAudit("sshd.start", "started sshd", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "runtime": s.mgr.Status()})
}

func (s *Server) handleStop(w http.ResponseWriter, _ *http.Request) {
	if err := s.mgr.Stop(); err != nil {
		s.store.RecordAudit("sshd.stop", err.Error(), false)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.store.RecordAudit("sshd.stop", "stopped sshd", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "runtime": s.mgr.Status()})
}

func (s *Server) handleReload(w http.ResponseWriter, _ *http.Request) {
	if err := s.mgr.Reload(s.store.GetConfig(), s.store.ListKeys()); err != nil {
		s.store.RecordAudit("sshd.reload", err.Error(), false)
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.store.RecordAudit("sshd.reload", "reloaded sshd", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "runtime": s.mgr.Status()})
}

func (s *Server) handleListKeys(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "keys": s.store.ListKeys()})
}

func (s *Server) handleAddKey(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Label     string `json:"label"`
		PublicKey string `json:"publicKey"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	parsed, err := sshd.ParseAuthorizedKey(body.PublicKey, body.Label)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	saved, err := s.store.AddKey(parsed)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if err := s.mgr.SyncAuthorizedKeys(s.store.ListKeys()); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.store.RecordAudit("key.add", saved.Fingerprint+" "+saved.Label, true)
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "key": saved})
}

func (s *Server) handleDeleteKey(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	deleted, err := s.store.DeleteKey(id)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if !deleted {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "key not found"})
		return
	}
	_ = s.mgr.SyncAuthorizedKeys(s.store.ListKeys())
	s.store.RecordAudit("key.delete", id, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleExport(w http.ResponseWriter, _ *http.Request) {
	cfg := s.store.GetConfig()
	st := s.mgr.Status()
	bundle := sshd.BuildExport(cfg, st.HostKeys, st.DetectedAgents)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "export": bundle})
}

func (s *Server) handleAudit(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "audit": s.store.ListAudit()})
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	limited := io.LimitReader(r.Body, maxBodyBytes)
	dec := json.NewDecoder(limited)
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
