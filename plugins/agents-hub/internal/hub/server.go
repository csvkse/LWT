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
	Root           string
	VolumeDir      string
	BridgeTok      string
	InternalSecret string
	ListenAddr     string
	Version        string
}

// Server owns the store, settings and job registry.
type Server struct {
	cfg        Config
	store      *store.Store
	mu         sync.RWMutex
	providerMu sync.Mutex
	// providerEditOldKey carries the pre-edit secret for an active provider
	// while handlePutProvider holds providerMu, so a plugin re-apply rollback
	// can restore the previous remote model configuration.
	providerEditOldKey    string
	providerEditOldKeySet bool
	// gitMu serializes every git preview, apply and legacy git job so two
	// operations never race on .git/index.lock or the worktree.
	gitMu    sync.Mutex
	gitPlans *gitPlanCache
	settings store.Settings
	jobs     *jobRegistry
	plans    *planCache

	// agentsCache memoizes detectAgents for agentsCacheTTL. agentsMu also
	// guards agentsRefreshing, the single-flight flag so concurrent refreshes
	// coalesce onto one probe pass instead of spawning one per request.
	agentsMu          sync.Mutex
	agentsCache       []AgentStatus
	agentsCacheAt     time.Time
	agentsRefreshing  bool
	agentsRefreshDone chan struct{}

	// mcpCacheMu serializes read-modify-write updates to mcp_tools_cache.json.
	mcpCacheMu sync.Mutex

	// Background mirror reconciler lifecycle (started explicitly by main.go).
	reconcileOnce sync.Once
	reconcileStop chan struct{}
	reconcileDone chan struct{}

	// Account status probe cache / single-flight, quota cache / single-flight
	// and embedded login PTY sessions.
	accountProbes *accountProbeState
	accountQuotas *accountQuotaState
	loginPTYs     *loginPTYManager

	// aitool manages the versioned AITool full-runtime tree and shared host.
	aitoolMu sync.Mutex
	aitool   *aitoolRuntime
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
	cleanupStaleAccountStaging(st.Dir(), accountStagingMaxAge)
	srv := &Server{cfg: cfg, store: st, settings: settings, jobs: newJobRegistry(), plans: newPlanCache(), gitPlans: newGitPlanCache()}
	volRoot := filepath.Join(filepath.Dir(cfg.VolumeDir), "aitoolcli")
	if strings.TrimSpace(os.Getenv("LWT_VOLUME_AITOOLCLI")) != "" {
		volRoot = strings.TrimSpace(os.Getenv("LWT_VOLUME_AITOOLCLI"))
	}
	srv.aitool = newAitoolRuntime(volRoot, settings.AitoolWorkspaceRoot)
	srv.aitool.stateDir = cfg.VolumeDir
	return srv, nil
}

// aitoolRuntime returns the initialized AITool runtime, lazily creating one
// for Server values built directly in tests.
func (s *Server) aitoolRuntime() *aitoolRuntime {
	s.aitoolMu.Lock()
	defer s.aitoolMu.Unlock()
	if s.aitool == nil {
		volRoot := strings.TrimSpace(os.Getenv("LWT_VOLUME_AITOOLCLI"))
		if volRoot == "" {
			volRoot = filepath.Join(os.TempDir(), "agents-hub-aitoolcli")
		}
		s.aitool = newAitoolRuntime(volRoot, "/data/lwt/works")
		s.aitool.stateDir = s.cfg.VolumeDir
	}
	return s.aitool
}

// Close releases resources.
func (s *Server) Close() error {
	if s.aitool != nil {
		s.aitool.stopOwnedHost(s.Settings())
	}
	s.closeAllLoginPTYs()
	if s.reconcileStop != nil {
		select {
		case <-s.reconcileStop:
		default:
			close(s.reconcileStop)
		}
		if s.reconcileDone != nil {
			<-s.reconcileDone
		}
	}
	return s.store.Close()
}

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
	mux.HandleFunc("POST /git/pull/preview", s.auth(s.handleGitPullPreview))
	mux.HandleFunc("POST /git/pull/apply", s.auth(s.handleGitPullApply))
	mux.HandleFunc("POST /git/push/preview", s.auth(s.handleGitPushPreview))
	mux.HandleFunc("POST /git/push/apply", s.auth(s.handleGitPushApply))
	mux.HandleFunc("POST /git/commit-push", s.auth(s.handleGitCommitPush))

	mux.HandleFunc("POST /sync/cloudcli", s.auth(s.handleSyncCloudcli))
	mux.HandleFunc("POST /sync/skills", s.auth(s.handleSyncSkills))

	mux.HandleFunc("GET /agents", s.auth(s.handleAgents))
	mux.HandleFunc("GET /agents/{id}/defaults", s.auth(s.handleGetAgentDefaults))
	mux.HandleFunc("PUT /agents/{id}/defaults", s.auth(s.handlePutAgentDefaults))
	mux.HandleFunc("GET /agents/{id}/config-file", s.auth(s.handleGetAgentConfigFile))
	mux.HandleFunc("PUT /agents/{id}/config-file", s.auth(s.handlePutAgentConfigFile))
	mux.HandleFunc("POST /agents/{id}/install", s.auth(s.handleAgentInstall))
	mux.HandleFunc("POST /agents/{id}/update", s.auth(s.handleAgentUpdate))
	mux.HandleFunc("POST /agents/{id}/uninstall", s.auth(s.handleAgentUninstall))
	mux.HandleFunc("GET /agents/aitoolcli/runtime", s.auth(s.handleAitoolRuntimeStatus))
	mux.HandleFunc("POST /agents/aitoolcli/runtime/ensure", s.auth(s.handleAitoolRuntimeEnsure))
	mux.HandleFunc("POST /agents/aitoolcli/run", s.auth(s.handleAitoolRun))
	mux.HandleFunc("POST /agents/aitoolcli/restore-backup", s.auth(s.handleAitoolRestoreBackup))
	mux.HandleFunc("GET /agents/aitoolcli/service/providers", s.auth(s.handleAitoolProviders))
	mux.HandleFunc("POST /agents/aitoolcli/service/providers/sync", s.auth(s.handleAitoolProvidersSync))
	mux.HandleFunc("POST /agents/aitoolcli/service/providers/probe", s.auth(s.handleAitoolProviderProbe))
	mux.HandleFunc("GET /agents/aitoolcli/dev-update/status", s.auth(s.handleAitoolDevUpdateStatus))
	mux.HandleFunc("POST /agents/aitoolcli/dev-update/apply", s.auth(s.handleAitoolDevUpdateApply))
	mux.HandleFunc("POST /agents/aitoolcli/dev-update/rollback", s.auth(s.handleAitoolDevUpdateRollback))

	mux.HandleFunc("GET /providers", s.auth(s.handleProviders))
	mux.HandleFunc("POST /providers/reconcile", s.auth(s.handleProvidersReconcile))
	mux.HandleFunc("PUT /providers/{id}", s.auth(s.handlePutProvider))
	mux.HandleFunc("DELETE /providers/{id}", s.auth(s.handleDeleteProvider))
	mux.HandleFunc("POST /providers/{id}/preview", s.auth(s.handleProviderPreview))
	mux.HandleFunc("POST /providers/{id}/test", s.auth(s.handleProviderTest))
	mux.HandleFunc("POST /providers/{id}/activate", s.auth(s.handleProviderActivate))
	mux.HandleFunc("POST /providers/{id}/deactivate", s.auth(s.handleProviderDeactivate))

	mux.HandleFunc("GET /accounts", s.auth(s.handleAccounts))
	mux.HandleFunc("POST /accounts/probe", s.auth(s.handleAccountProbe))
	mux.HandleFunc("POST /accounts/{id}/probe", s.auth(s.handleAccountProbeSingle))
	mux.HandleFunc("POST /accounts/quota", s.auth(s.handleAccountQuota))
	mux.HandleFunc("PUT /accounts/{id}", s.auth(s.handlePutAccount))
	mux.HandleFunc("DELETE /accounts/{id}", s.auth(s.handleDeleteAccount))
	mux.HandleFunc("POST /accounts/{id}/login-session", s.auth(s.handleAccountLoginSession))
	mux.HandleFunc("GET /accounts/{id}/staging-status", s.auth(s.handleAccountStagingStatus))
	mux.HandleFunc("POST /accounts/{id}/login-pty", s.auth(s.handleAccountLoginPTYStart))
	mux.HandleFunc("GET /accounts/{id}/login-pty/{sessionId}", s.auth(s.handleAccountLoginPTYPoll))
	mux.HandleFunc("POST /accounts/{id}/login-pty/{sessionId}/input", s.auth(s.handleAccountLoginPTYInput))
	mux.HandleFunc("POST /accounts/{id}/login-pty/{sessionId}/resize", s.auth(s.handleAccountLoginPTYResize))
	mux.HandleFunc("DELETE /accounts/{id}/login-pty/{sessionId}", s.auth(s.handleAccountLoginPTYClose))
	mux.HandleFunc("POST /accounts/{id}/capture", s.auth(s.handleAccountCapture))
	mux.HandleFunc("POST /accounts/{id}/switch", s.auth(s.handleAccountSwitch))
	mux.HandleFunc("POST /accounts/{id}/preview", s.auth(s.handleAccountPreview))
	mux.HandleFunc("POST /accounts/recovery/rollback", s.auth(s.handleAccountRecoveryRollback))

	mux.HandleFunc("GET /mcp", s.auth(s.handleGetMCP))
	mux.HandleFunc("PUT /mcp/servers/{id}", s.auth(s.handlePutMCPServer))
	mux.HandleFunc("DELETE /mcp/servers/{id}", s.auth(s.handleDeleteMCPServer))
	mux.HandleFunc("GET /mcp/servers/{id}/tools", s.auth(s.handleGetMCPServerTools))
	mux.HandleFunc("POST /mcp/servers/{id}/probe", s.auth(s.handleProbeMCPServer))
	mux.HandleFunc("POST /mcp/probe", s.auth(s.handleProbeAllMCP))
	mux.HandleFunc("POST /mcp/import", s.auth(s.handleImportMCP))
	mux.HandleFunc("PUT /mcp/bindings", s.auth(s.handlePutMCPBindings))
	mux.HandleFunc("GET /mcp/preview", s.auth(s.handlePreviewMCP))
	mux.HandleFunc("POST /mcp/sync", s.auth(s.handleSyncMCP))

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

// auth verifies the platform-injected X-LWT-Internal-Secret or the plugin's
// own bridge token using constant-time comparison. Structural-only JWT checks
// are intentionally disallowed.
func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.authorized(r) {
			next(w, r)
			return
		}
		writeErr(w, http.StatusUnauthorized, "UNAUTHORIZED", "bridge token or platform internal secret required")
	}
}

func (s *Server) authorized(r *http.Request) bool {
	if s.cfg.InternalSecret != "" {
		provided := strings.TrimSpace(r.Header.Get("X-LWT-Internal-Secret"))
		if provided != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(s.cfg.InternalSecret)) == 1 {
			return true
		}
	}
	if s.cfg.BridgeTok != "" {
		provided := r.Header.Get("X-CloudCLI-Bridge-Token")
		if provided == "" {
			provided = r.Header.Get("X-Agents-Hub-Token")
		}
		if provided != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(s.cfg.BridgeTok)) == 1 {
			return true
		}
	}
	return false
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
	Root                *string           `json:"root"`
	Targets             map[string]string `json:"targets"`
	PromptSources       map[string]string `json:"promptSources"`
	PromptMaster        *string           `json:"promptMaster"`
	CloudcliVolume      *string           `json:"cloudcliVolume"`
	AitoolEndpoint               *string           `json:"aitoolEndpoint"`
	AitoolWorkspaceRoot          *string           `json:"aitoolWorkspaceRoot"`
	AitoolCompactTier            *string           `json:"aitoolCompactTier"`
	AitoolCompactAtPercent       *int              `json:"aitoolCompactAtPercent"`
	AitoolCompactThresholdTokens *int              `json:"aitoolCompactThresholdTokens"`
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
	if patch.AitoolEndpoint != nil {
		value := strings.TrimSpace(*patch.AitoolEndpoint)
		if value == "" {
			value = aitoolDefaultEndpoint
		}
		if _, err := endpointHostPort(value); err != nil {
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, "BAD_AITOOL_ENDPOINT", "aitoolEndpoint must be an http(s) URL")
			return
		}
		next.AitoolEndpoint = value
	}
	if patch.AitoolWorkspaceRoot != nil {
		value := strings.TrimSpace(*patch.AitoolWorkspaceRoot)
		if value != "" && !filepath.IsAbs(value) {
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, "BAD_AITOOL_WORKSPACE_ROOT", "aitoolWorkspaceRoot must be an absolute path")
			return
		}
		if value == "" {
			value = "/data/lwt/works"
		}
		next.AitoolWorkspaceRoot = value
	}
	if patch.AitoolCompactTier != nil {
		tier := strings.ToLower(strings.TrimSpace(*patch.AitoolCompactTier))
		switch tier {
		case "", "aggressive", "balanced", "conservative", "off":
			next.AitoolCompactTier = tier
		default:
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, "BAD_AITOOL_COMPACT_TIER", "aitoolCompactTier must be aggressive, balanced, conservative, off, or empty")
			return
		}
	}
	if patch.AitoolCompactAtPercent != nil {
		pct := *patch.AitoolCompactAtPercent
		if pct != 0 && (pct < 20 || pct > 95) {
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, "BAD_AITOOL_COMPACT_AT_PERCENT", "aitoolCompactAtPercent must be 0 or between 20 and 95")
			return
		}
		next.AitoolCompactAtPercent = pct
	}
	if patch.AitoolCompactThresholdTokens != nil {
		tok := *patch.AitoolCompactThresholdTokens
		if tok < 0 {
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, "BAD_AITOOL_COMPACT_THRESHOLD_TOKENS", "aitoolCompactThresholdTokens must be >= 0")
			return
		}
		next.AitoolCompactThresholdTokens = tok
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

// ---------- git (handlers live in git_ops.go) ----------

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
// AgentStatus and handleAgents are implemented in agents_mgr.go.

// ---------- helpers used by handlers in other files ----------

func newToken() string {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return ""
	}
	return hex.EncodeToString(buf)
}

func nowRFC3339() string { return time.Now().UTC().Format(time.RFC3339Nano) }
