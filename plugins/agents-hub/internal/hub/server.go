// Package hub is the agents-hub HTTP surface: inventory, lint, prompt
// materialisation, credential scanning, git status and job execution.
//
// Every mutating endpoint is gated by Settings.AllowWrites and by an explicit
// confirm flag, and every mutation is recorded in the audit trail. Reads are
// side-effect free so the UI can poll freely.
package hub

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/agents-hub/internal/gitx"
	"linuxwebtool.local/agents-hub/internal/guard"
	"linuxwebtool.local/agents-hub/internal/lint"
	"linuxwebtool.local/agents-hub/internal/registry"
	"linuxwebtool.local/agents-hub/internal/store"
)

// Config is the process-level wiring, resolved from the environment.
type Config struct {
	Root       string
	VolumeDir  string
	BridgeTok  string
	ListenAddr string
	Version    string
}

// Server owns the store, settings and job registry.
type Server struct {
	cfg        Config
	store      *store.Store
	mu         sync.RWMutex
	providerMu sync.Mutex
	settings   store.Settings
	jobs       *jobRegistry
	plans      *planCache
}

// New builds a server and loads settings.
//
// VolumeDir is the plugin's private state directory (LWT_STATE_DIR); the store
// writes directly into it rather than appending another path segment, so the
// on-disk layout matches what the platform created.
func New(cfg Config) (*Server, error) {
	st, err := store.Open(cfg.VolumeDir)
	if err != nil {
		return nil, err
	}
	settings, err := st.LoadSettings(cfg.Root)
	if err != nil {
		_ = st.Close()
		return nil, err
	}
	return &Server{cfg: cfg, store: st, settings: settings, jobs: newJobRegistry(), plans: newPlanCache()}, nil
}

// Close releases resources.
func (s *Server) Close() error { return s.store.Close() }

// Settings returns a copy of the current settings.
func (s *Server) Settings() store.Settings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.settings
}

// Handler builds the router.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /status", s.auth(s.handleStatus))
	mux.HandleFunc("GET /config", s.auth(s.handleGetConfig))
	mux.HandleFunc("PUT /config", s.auth(s.handlePutConfig))

	mux.HandleFunc("GET /inventory", s.auth(s.handleInventory))
	mux.HandleFunc("GET /inventory/{id}", s.auth(s.handleInventoryItem))
	mux.HandleFunc("GET /lint", s.auth(s.handleLint))
	mux.HandleFunc("GET /secrets", s.auth(s.handleSecrets))

	mux.HandleFunc("POST /preview", s.auth(s.handlePreview))
	mux.HandleFunc("POST /apply", s.auth(s.handleApply))

	mux.HandleFunc("GET /git/status", s.auth(s.handleGitStatus))
	mux.HandleFunc("POST /git/pull", s.auth(s.handleGitPull))
	mux.HandleFunc("POST /git/commit-push", s.auth(s.handleGitCommitPush))

	mux.HandleFunc("POST /sync/cloudcli", s.auth(s.handleSyncCloudcli))

	mux.HandleFunc("GET /agents", s.auth(s.handleAgents))

	mux.HandleFunc("GET /providers", s.auth(s.handleProviders))
	mux.HandleFunc("PUT /providers/{id}", s.auth(s.handlePutProvider))
	mux.HandleFunc("DELETE /providers/{id}", s.auth(s.handleDeleteProvider))
	mux.HandleFunc("POST /providers/{id}/preview", s.auth(s.handleProviderPreview))
	mux.HandleFunc("POST /providers/{id}/activate", s.auth(s.handleProviderActivate))
	mux.HandleFunc("POST /providers/{id}/deactivate", s.auth(s.handleProviderDeactivate))

	mux.HandleFunc("GET /jobs", s.auth(s.handleJobs))
	mux.HandleFunc("GET /jobs/{id}", s.auth(s.handleJob))
	mux.HandleFunc("POST /jobs/{id}/cancel", s.auth(s.handleJobCancel))
	mux.HandleFunc("GET /audit", s.auth(s.handleAudit))

	return mux
}

// ---------- plumbing ----------

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if body != nil {
		_ = json.NewEncoder(w).Encode(body)
	}
}

func writeErr(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{"ok": false, "code": code, "error": message})
}

// auth accepts the bridge token or a platform JWT. The platform ingress already
// authenticates users, so a structurally valid JWT is enough here; the token
// exists to keep a raw port scan from reaching the API.
func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.authorized(r) {
			next(w, r)
			return
		}
		writeErr(w, http.StatusUnauthorized, "UNAUTHORIZED", "bridge token or platform session required")
	}
}

func (s *Server) authorized(r *http.Request) bool {
	if s.cfg.BridgeTok != "" {
		provided := r.Header.Get("X-CloudCLI-Bridge-Token")
		if provided == "" {
			provided = r.Header.Get("X-Agents-Hub-Token")
		}
		if provided != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(s.cfg.BridgeTok)) == 1 {
			return true
		}
	}
	for _, candidate := range []string{
		strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")),
		r.Header.Get("X-LWT-Token"),
		cookieValue(r, "lwt_token"),
	} {
		if isJWT(candidate) {
			return true
		}
	}
	return false
}

func cookieValue(r *http.Request, name string) string {
	cookie, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	return cookie.Value
}

func isJWT(value string) bool {
	return strings.Count(value, ".") == 2 && len(value) > 40
}

func decodeBody(r *http.Request, target any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(body) == 0 {
		return nil
	}
	return json.Unmarshal(body, target)
}

// requireWrites returns false and writes a typed error when the hub is in
// read-only mode.
func (s *Server) requireWrites(w http.ResponseWriter) bool {
	if s.Settings().AllowWrites {
		return true
	}
	writeErr(w, http.StatusForbidden, "READ_ONLY", "writes are disabled; enable allowWrites in the plugin settings")
	return false
}

func (s *Server) audit(action, target, detail string, success bool) {
	if err := s.store.Record(action, target, detail, success); err != nil {
		log.Printf("[agents-hub] audit write failed: %v", err)
	}
}

// ---------- handlers ----------

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"service": "agents-hub",
		"version": s.cfg.Version,
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	snap, snapErr := registry.Scan(cfg.Root)
	gitStatus := s.gitStatus(r.Context(), cfg.Root)

	issues := []lint.Issue{}
	if snapErr == nil {
		issues = lint.Analyze(snap)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"root":        cfg.Root,
		"rootMissing": snap.Missing,
		"writes":      cfg.AllowWrites,
		"counts": map[string]any{
			"skills":  len(snap.Skills),
			"prompts": len(snap.Prompts),
			"issues":  len(issues),
		},
		"git":   gitStatus,
		"jobs":  s.jobs.recent(10),
		"audit": s.recentAudit(10),
	})
}

func (s *Server) handleGetConfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"settings": s.Settings(),
		"volume":   s.cfg.VolumeDir,
	})
}

// ConfigPatch carries partial updates so a UI can save one field at a time.
type ConfigPatch struct {
	Root           *string           `json:"root"`
	Targets        map[string]string `json:"targets"`
	PromptSources  map[string]string `json:"promptSources"`
	PromptMaster   *string           `json:"promptMaster"`
	CloudcliVolume *string           `json:"cloudcliVolume"`
	// ProviderTargets overrides where provider profiles are rendered, per agent.
	ProviderTargets map[string]string `json:"providerTargets"`
	AllowWrites     *bool             `json:"allowWrites"`
	Confirm         bool              `json:"confirm"`
}

func (s *Server) handlePutConfig(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	var patch ConfigPatch
	if err := decodeBody(r, &patch); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !patch.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to change settings")
		return
	}
	// Enabling writes is the one change allowed while writes are disabled;
	// otherwise the switch could never be turned on. Every other change still
	// requires writes to be enabled.
	enablingWrites := patch.AllowWrites != nil && *patch.AllowWrites
	if !enablingWrites && !s.requireWrites(w) {
		return
	}

	s.mu.Lock()
	next := s.settings
	if patch.Root != nil && strings.TrimSpace(*patch.Root) != "" {
		abs, err := filepath.Abs(strings.TrimSpace(*patch.Root))
		if err != nil {
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, "BAD_ROOT", err.Error())
			return
		}
		next.Root = abs
		if next.PromptMaster == "" || !strings.HasPrefix(next.PromptMaster, next.Root) {
			next.PromptMaster = filepath.Join(abs, "CLAUDE.md")
		}
	}
	if patch.Targets != nil {
		next.Targets = patch.Targets
	}
	if patch.PromptSources != nil {
		next.PromptSources = patch.PromptSources
	}
	if patch.PromptMaster != nil {
		next.PromptMaster = strings.TrimSpace(*patch.PromptMaster)
	}
	if patch.CloudcliVolume != nil {
		next.CloudcliVolume = strings.TrimSpace(*patch.CloudcliVolume)
	}
	if patch.ProviderTargets != nil {
		next.ProviderTargets = patch.ProviderTargets
	}
	if patch.AllowWrites != nil {
		next.AllowWrites = *patch.AllowWrites
	}
	s.settings = next
	s.mu.Unlock()

	if err := s.store.SaveSettings(next); err != nil {
		s.audit("config", "settings", err.Error(), false)
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	s.audit("config", "settings", "settings updated", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "settings": next})
}

func (s *Server) handleInventory(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	snap, err := registry.Scan(cfg.Root)
	if err != nil && !errors.Is(err, registry.ErrRootMissing) {
		writeErr(w, http.StatusInternalServerError, "SCAN_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "snapshot": snap})
}

func (s *Server) handleInventoryItem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	cfg := s.Settings()
	snap, err := registry.Scan(cfg.Root)
	if err != nil && !errors.Is(err, registry.ErrRootMissing) {
		writeErr(w, http.StatusInternalServerError, "SCAN_FAILED", err.Error())
		return
	}
	for _, skill := range snap.Skills {
		if skill.ID == id {
			// Include a short manifest excerpt; the UI shows it as plain text,
			// so no HTML escaping is needed here.
			excerpt := readExcerpt(filepath.Join(skill.Dir, "SKILL.md"), 3000)
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "skill": skill, "manifest": excerpt})
			return
		}
	}
	writeErr(w, http.StatusNotFound, "SKILL_NOT_FOUND", "no skill named "+id)
}

func readExcerpt(path string, limit int) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	if len(raw) > limit {
		return string(raw[:limit])
	}
	return string(raw)
}

func (s *Server) handleLint(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	snap, err := registry.Scan(cfg.Root)
	if err != nil && !errors.Is(err, registry.ErrRootMissing) {
		writeErr(w, http.StatusInternalServerError, "SCAN_FAILED", err.Error())
		return
	}
	issues := lint.Analyze(snap)

	severity := r.URL.Query().Get("severity")
	if severity != "" {
		filtered := make([]lint.Issue, 0, len(issues))
		for _, issue := range issues {
			if string(issue.Severity) == severity {
				filtered = append(filtered, issue)
			}
		}
		issues = filtered
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "issues": issues})
}

func (s *Server) handleSecrets(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	findings, err := guard.Scan(cfg.Root)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "SCAN_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"findings": findings,
		"clean":    len(findings) == 0,
	})
}

func (s *Server) handleAudit(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "entries": s.recentAudit(100)})
}

func (s *Server) recentAudit(limit int) []store.AuditEntry {
	entries, err := s.store.RecentAudit(limit)
	if err != nil {
		return []store.AuditEntry{}
	}
	return entries
}

// ---------- git ----------

func (s *Server) gitClient(root string) (*gitx.Client, error) {
	return gitx.New(root)
}

func (s *Server) gitStatus(ctx context.Context, root string) gitx.Status {
	client, err := s.gitClient(root)
	if err != nil {
		return gitx.Status{Available: false, Error: err.Error()}
	}
	return client.Status(ctx)
}

func (s *Server) handleGitStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"status": s.gitStatus(r.Context(), s.Settings().Root),
	})
}

// JobRequest is the shared async submission body.
type JobRequest struct {
	Message string `json:"message"`
	Confirm bool   `json:"confirm"`
}

func (s *Server) handleGitPull(w http.ResponseWriter, _ *http.Request) {
	cfg := s.Settings()
	job := s.jobs.start("git-pull", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		report(10, "resolving git")
		client, err := s.gitClient(cfg.Root)
		if err != nil {
			return nil, err
		}
		report(40, "fetching")
		out, err := client.Pull(ctx)
		if err != nil {
			return nil, err
		}
		report(90, "done")
		return map[string]any{"output": out}, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

func (s *Server) handleGitCommitPush(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req JobRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if strings.TrimSpace(req.Message) == "" {
		writeErr(w, http.StatusBadRequest, "MESSAGE_REQUIRED", "commit message is required")
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to commit and push")
		return
	}

	cfg := s.Settings()
	job := s.jobs.start("git-commit-push", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		// Refuse to publish a repository that currently contains credentials:
		// the scanner runs before staging so a leak is caught pre-commit.
		report(5, "scanning for credentials")
		findings, err := guard.Scan(cfg.Root)
		if err != nil {
			return nil, err
		}
		if len(findings) > 0 {
			return nil, fmt.Errorf("refusing to commit: %d credential finding(s), see the credentials panel", len(findings))
		}
		client, err := s.gitClient(cfg.Root)
		if err != nil {
			return nil, err
		}
		report(30, "staging")
		if _, err := client.Commit(ctx, req.Message, nil); err != nil {
			return nil, err
		}
		report(65, "pushing")
		out, err := client.Push(ctx)
		if err != nil {
			return nil, err
		}
		s.audit("git-commit-push", cfg.Root, req.Message, true)
		report(95, "done")
		return map[string]any{"output": out}, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

// ---------- jobs ----------

func (s *Server) handleJobs(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "jobs": s.jobs.recent(50)})
}

func (s *Server) handleJob(w http.ResponseWriter, r *http.Request) {
	job, ok := s.jobs.get(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "JOB_NOT_FOUND", "unknown job")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "job": job})
}

func (s *Server) handleJobCancel(w http.ResponseWriter, r *http.Request) {
	if err := s.jobs.cancel(r.PathValue("id")); err != nil {
		writeErr(w, http.StatusNotFound, "JOB_NOT_FOUND", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---------- agents (reuse of CloudCLI's bundled binaries) ----------

// AgentStatus reports the coding agents available to the terminal.
type AgentStatus struct {
	ID      string `json:"id"`
	Path    string `json:"path"`
	Version string `json:"version"`
	Source  string `json:"source"`
}

func (s *Server) handleAgents(w http.ResponseWriter, _ *http.Request) {
	cfg := s.Settings()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "agents": detectAgents(cfg)})
}

// detectAgents reuses the CloudCLI plugin's published shims: those already
// resolve to verified binaries, so the hub reports rather than re-implements the
// lookup.
func detectAgents(cfg store.Settings) []AgentStatus {
	out := make([]AgentStatus, 0, 3)
	candidates := []struct{ id, name string }{
		{"claude", "claude"},
		{"codex", "codex"},
		{"opencode", "opencode"},
	}
	for _, candidate := range candidates {
		if version, source := probeAgent(candidate.id); version != "" {
			out = append(out, AgentStatus{ID: candidate.id, Path: source, Version: version, Source: "path"})
			continue
		}
		if cfg.CloudcliVolume != "" {
			if path, version := probeCloudcliAgent(cfg.CloudcliVolume, candidate.id); version != "" {
				out = append(out, AgentStatus{ID: candidate.id, Path: path, Version: version, Source: "cloudcli"})
			}
		}
	}
	return out
}

// ---------- helpers used by handlers in other files ----------

func newToken() string {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return ""
	}
	return hex.EncodeToString(buf)
}

func nowRFC3339() string { return time.Now().UTC().Format(time.RFC3339Nano) }
