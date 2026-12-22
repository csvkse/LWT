package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	acphttp "linuxwebtool.local/acp-http"
	"linuxwebtool.local/acp-http/internal/backend"
	"linuxwebtool.local/acp-http/internal/mask"
	"linuxwebtool.local/acp-http/internal/model"
	"linuxwebtool.local/acp-http/internal/store"
)

const maxRequestBodyBytes = 1024 * 1024

type Server struct {
	stateDir        string
	store           *store.Store
	registry        *backend.Registry
	internalSecret  string
	mu              sync.Mutex
	activeCancels   map[string]context.CancelFunc
	activeEphemeral int
	mux             *http.ServeMux
}

func New(stateDir string, reg *backend.Registry) (*Server, error) {
	st, err := store.New(stateDir)
	if err != nil {
		return nil, err
	}
	if reg == nil {
		reg = backend.DefaultRegistry()
	}
	s := &Server{
		stateDir:       stateDir,
		store:          st,
		registry:       reg,
		internalSecret: os.Getenv("LWT_INTERNAL_SECRET"),
		activeCancels:  map[string]context.CancelFunc{},
		mux:            http.NewServeMux(),
	}
	s.routes()
	return s, nil
}

func (s *Server) Start() {}

func (s *Server) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, cancel := range s.activeCancels {
		cancel()
		delete(s.activeCancels, id)
	}
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) hasInternalSecret(r *http.Request) bool {
	if s.internalSecret == "" {
		return false
	}
	got := r.Header.Get("X-LWT-Internal-Secret")
	if got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.internalSecret)) == 1
}

func (s *Server) controlAuthorized(r *http.Request) bool {
	if s.internalSecret == "" {
		return true
	}
	return s.hasInternalSecret(r)
}

func (s *Server) rpcAuthorized(r *http.Request) bool {
	// Path 1: forwarded by LWT Ingress after BearerTokenAuthStrategy succeeded.
	if s.hasInternalSecret(r) {
		return true
	}
	// Path 2: direct loopback / SSH -N -L tunnel call authenticated by plugin secrets.json bearerToken.
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) <= 7 || !strings.EqualFold(auth[:7], "Bearer ") {
		return false
	}
	got := strings.TrimSpace(auth[7:])
	want := s.store.GetSecrets().BearerToken
	if got == "" || want == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

func (s *Server) guardControl(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.controlAuthorized(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("POST /acp", s.handleAcpRPC)
	// Also accept POST / when a prefix-stripping Ingress forwarder removes /plugins/acp-http/acp.
	s.mux.HandleFunc("POST /", s.handleAcpRPC)
	s.mux.HandleFunc("GET /api/v1/status", s.guardControl(s.handleStatus))
	s.mux.HandleFunc("GET /api/v1/config", s.guardControl(s.handleGetConfig))
	s.mux.HandleFunc("PUT /api/v1/config", s.guardControl(s.handlePutConfig))
	s.mux.HandleFunc("POST /api/v1/token/rotate", s.guardControl(s.handleRotateToken))
	s.mux.HandleFunc("GET /api/v1/export/acp-http", s.guardControl(s.handleExport))
	s.mux.HandleFunc("GET /api/v1/audit", s.guardControl(s.handleAudit))
	// Custom action compatibility for plugin platform card
	s.mux.HandleFunc("GET /status", s.guardControl(s.handleStatus))
	s.mux.HandleFunc("POST /status", s.guardControl(s.handleStatus))

	uiFS, err := fs.Sub(acphttp.UIAssets, "ui")
	if err == nil {
		s.mux.Handle("GET /", http.FileServer(http.FS(uiFS)))
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "acp-http"})
}

func (s *Server) probeAgents(cfg model.Config) []model.AgentProbe {
	out := make([]model.AgentProbe, 0, len(cfg.Agents))
	for _, ag := range cfg.Agents {
		resolved := backend.ResolveBinary(ag.Binary)
		enforced := false
		rationale := "unknown backend"
		if adapter, ok := s.registry.Resolve(ag.Backend); ok {
			enforced, rationale = adapter.ReadOnlySupport(ag)
		}
		out = append(out, model.AgentProbe{
			ID:                ag.ID,
			Backend:           ag.Backend,
			Kind:              ag.Kind,
			Binary:            ag.Binary,
			ResolvedPath:      resolved,
			Found:             resolved != "",
			Enabled:           ag.Enabled,
			ReadOnlyEnforced:  enforced,
			ReadOnlyRationale: rationale,
		})
	}
	return out
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	cfg := s.store.GetConfig()
	sec := s.store.GetSecrets()
	s.mu.Lock()
	active := len(s.activeCancels)
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"agents":       s.probeAgents(cfg),
		"activeRuns":   active,
		"tokenPreview": mask.Preview(sec.BearerToken),
		"tokenRotated": sec.RotatedAt,
		"capabilities": map[string]any{
			"ephemeralEnv":    true,
			"ephemeralConfig": cfg.EphemeralConfigEnabled,
			"remoteProfile":   true,
			"credentialModes": []string{"ephemeral", "remote-default", "remote-profile"},
		},
		"config": cfg,
	})
}

func (s *Server) handleGetConfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "config": s.store.GetConfig()})
}

func (s *Server) handlePutConfig(w http.ResponseWriter, r *http.Request) {
	var cfg model.Config
	if err := json.NewDecoder(io.LimitReader(r.Body, maxRequestBodyBytes)).Decode(&cfg); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if cfg.RequestTimeoutSeconds <= 0 {
		cfg.RequestTimeoutSeconds = 300
	}
	if cfg.MaxResponseBytes <= 0 || cfg.MaxResponseBytes > 8*1024*1024 {
		cfg.MaxResponseBytes = 8 * 1024 * 1024
	}
	if len(cfg.AllowedRoots) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "allowedRoots cannot be empty"})
		return
	}
	for _, root := range cfg.AllowedRoots {
		if !filepath.IsAbs(root) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "allowedRoots entries must be absolute paths"})
			return
		}
	}
	if err := s.store.SetConfig(cfg); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.store.RecordAudit(model.AuditEvent{Action: "config.update", Success: true, Detail: fmt.Sprintf("%d agents configured", len(cfg.Agents))})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "config": cfg})
}

func (s *Server) handleRotateToken(w http.ResponseWriter, _ *http.Request) {
	sec, err := s.store.RotateToken()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.store.RecordAudit(model.AuditEvent{Action: "token.rotate", Success: true, Detail: mask.Preview(sec.BearerToken)})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"bearerToken":  sec.BearerToken,
		"tokenPreview": mask.Preview(sec.BearerToken),
		"rotatedAt":    sec.RotatedAt,
	})
}

func (s *Server) handleExport(w http.ResponseWriter, _ *http.Request) {
	cfg := s.store.GetConfig()
	envName := cfg.AuthEnvName
	if envName == "" {
		envName = "LWT_ACP_TOKEN"
	}
	direct := map[string]any{
		"id":                fmt.Sprintf("acp-%s-tunnel", cfg.DefaultAgent),
		"adapter":           "acp-http",
		"endpointUrl":       "http://127.0.0.1:18104/acp",
		"remoteCwd":         cfg.DefaultRemoteCwd,
		"remoteAgent":       cfg.DefaultAgent,
		"authEnv":           envName,
		"readonlyEnforced":  true,
		"executionLocality": "remote-repo",
		"supportsWrites":    true,
	}
	ingress := map[string]any{
		"id":                fmt.Sprintf("acp-%s-ingress", cfg.DefaultAgent),
		"adapter":           "acp-http",
		"endpointUrl":       "https://<lwt-host>/plugins/acp-http/acp",
		"remoteCwd":         cfg.DefaultRemoteCwd,
		"remoteAgent":       cfg.DefaultAgent,
		"authEnv":           "LWT_INTERNAL_SECRET",
		"tlsVerify":         true,
		"readonlyEnforced":  true,
		"executionLocality": "remote-repo",
		"supportsWrites":    true,
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true,
		"export": model.ExportBundle{
			DirectProfile:  direct,
			IngressProfile: ingress,
			TunnelCommand:  "ssh -N -L 18104:127.0.0.1:18104 -p 2222 root@<host>",
			EnvHint:        fmt.Sprintf("直连/SSH 隧道请使用 secrets.json 的 %s=<lwt_acp_...>；经 LWT Ingress 校验的是平台级 LWT_INTERNAL_SECRET（非管理员 API Key、非插件内部 token）", envName),
		},
	})
}

func (s *Server) handleAudit(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "audit": s.store.ListAudit()})
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

func (s *Server) handleAcpRPC(w http.ResponseWriter, r *http.Request) {
	if !s.rpcAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, rpcError(nil, -32000, "unauthorized: missing or invalid Bearer token"))
		return
	}
	var req rpcRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxRequestBodyBytes)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, rpcError(nil, -32700, "invalid JSON-RPC request: "+err.Error()))
		return
	}

	switch req.Method {
	case "initialize":
		writeJSON(w, http.StatusOK, map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"result": map[string]any{
				"protocolVersion": 1,
				"agentInfo":       map[string]any{"name": "lwt-acp-http", "version": "1.0.0"},
				"capabilities":    map[string]any{"streaming": true, "sse": true, "cancel": true},
			},
		})
	case "session/cancel":
		var p struct {
			SessionID string `json:"sessionId"`
		}
		_ = json.Unmarshal(req.Params, &p)
		cancelled := false
		if p.SessionID != "" {
			s.mu.Lock()
			if cancel, ok := s.activeCancels[p.SessionID]; ok {
				cancel()
				delete(s.activeCancels, p.SessionID)
				cancelled = true
			}
			s.mu.Unlock()
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"result":  map[string]any{"cancelled": cancelled},
		})
	case "session/prompt":
		s.handleSessionPrompt(w, r, req)
	default:
		writeJSON(w, http.StatusNotFound, rpcError(req.ID, -32601, "method not found: "+req.Method))
	}
}

func (s *Server) handleSessionPrompt(w http.ResponseWriter, r *http.Request, req rpcRequest) {
	var p struct {
		Cwd             string                   `json:"cwd"`
		Agent           string                   `json:"agent"`
		Mode            string                   `json:"mode"`
		SessionID       string                   `json:"sessionId"`
		CredentialMode  string                   `json:"credentialMode,omitempty"`
		RemoteProfile   string                   `json:"remoteProfile,omitempty"`
		EphemeralEnv    map[string]string        `json:"ephemeralEnv,omitempty"`
		AcpxEnv         map[string]string        `json:"acpxEnv,omitempty"`
		EphemeralConfig *backend.EphemeralConfig `json:"ephemeralConfig,omitempty"`
		Prompt          []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"prompt"`
	}
	if err := json.Unmarshal(req.Params, &p); err != nil {
		writeJSON(w, http.StatusBadRequest, rpcError(req.ID, -32602, "invalid params: "+err.Error()))
		return
	}
	var promptBuilder strings.Builder
	for _, part := range p.Prompt {
		if part.Text != "" {
			promptBuilder.WriteString(part.Text)
		}
	}
	promptText := strings.TrimSpace(promptBuilder.String())
	if promptText == "" {
		writeJSON(w, http.StatusBadRequest, rpcError(req.ID, -32602, "prompt text is empty"))
		return
	}

	cfg := s.store.GetConfig()
	cwd, err := validateCwd(p.Cwd, cfg.AllowedRoots)
	if err != nil {
		writeJSON(w, http.StatusForbidden, rpcError(req.ID, -32001, err.Error()))
		return
	}
	agentID := strings.TrimSpace(p.Agent)
	if agentID == "" {
		agentID = cfg.DefaultAgent
	}
	agentCfg, ok := findAgent(cfg, agentID)
	if !ok || !agentCfg.Enabled {
		writeJSON(w, http.StatusBadRequest, rpcError(req.ID, -32002, fmt.Sprintf("agent %q not found or disabled", agentID)))
		return
	}
	adapter, ok := s.registry.Resolve(agentCfg.Backend)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, rpcError(req.ID, -32003, "backend adapter unavailable: "+agentCfg.Backend))
		return
	}

	mode := strings.ToLower(strings.TrimSpace(p.Mode))
	if mode == "" {
		mode = "plan"
	}
	if mode != "plan" && mode != "workspace-write" {
		writeJSON(w, http.StatusBadRequest, rpcError(req.ID, -32602, "mode must be 'plan' or 'workspace-write'"))
		return
	}
	if mode == "plan" {
		if enforced, rationale := adapter.ReadOnlySupport(agentCfg); !enforced {
			s.store.RecordAudit(model.AuditEvent{
				Action: "session/prompt", Agent: agentID, Mode: mode, Success: false,
				Detail: "blocked unenforced read-only: " + rationale,
			})
			writeJSON(w, http.StatusForbidden, rpcError(req.ID, -32001, "read-only not enforced: "+rationale))
			return
		}
	}

	// Merge ephemeralEnv and compatible alias acpxEnv (reject conflicting values).
	mergedEnv := map[string]string{}
	for k, v := range p.EphemeralEnv {
		mergedEnv[k] = v
	}
	for k, v := range p.AcpxEnv {
		if prev, exists := mergedEnv[k]; exists && prev != v {
			writeJSON(w, http.StatusBadRequest, rpcError(req.ID, backend.ErrCodeInvalidParams, fmt.Sprintf("conflicting values for %q in ephemeralEnv and acpxEnv", k)))
			return
		}
		mergedEnv[k] = v
	}
	hasEphemeralEnv := len(mergedEnv) > 0
	wantsIsolate := p.EphemeralConfig != nil && p.EphemeralConfig.Isolate
	hasEphemeralCfg := p.EphemeralConfig != nil && (p.EphemeralConfig.Isolate || len(p.EphemeralConfig.Files) > 0)
	hasEphemeral := hasEphemeralEnv || hasEphemeralCfg

	reqCredMode := strings.ToLower(strings.TrimSpace(p.CredentialMode))
	remoteProfileName := strings.TrimSpace(p.RemoteProfile)
	if reqCredMode == "" {
		switch {
		case remoteProfileName != "":
			reqCredMode = "remote-profile"
		case hasEphemeral:
			reqCredMode = "ephemeral"
		default:
			reqCredMode = "remote-default"
		}
	}
	switch reqCredMode {
	case "remote-default":
		if hasEphemeralEnv || remoteProfileName != "" {
			writeJSON(w, http.StatusBadRequest, rpcError(req.ID, backend.ErrCodeInvalidParams, "credentialMode='remote-default' cannot be combined with ephemeralEnv/acpxEnv or remoteProfile"))
			return
		}
	case "ephemeral":
		if remoteProfileName != "" {
			writeJSON(w, http.StatusBadRequest, rpcError(req.ID, backend.ErrCodeInvalidParams, "credentialMode='ephemeral' cannot be combined with remoteProfile"))
			return
		}
	case "remote-profile":
		if hasEphemeralEnv {
			writeJSON(w, http.StatusBadRequest, rpcError(req.ID, backend.ErrCodeInvalidParams, "credentialMode='remote-profile' cannot be combined with ephemeralEnv/acpxEnv"))
			return
		}
		if remoteProfileName == "" {
			writeJSON(w, http.StatusBadRequest, rpcError(req.ID, backend.ErrCodeInvalidParams, "credentialMode='remote-profile' requires remoteProfile name"))
			return
		}
	default:
		writeJSON(w, http.StatusBadRequest, rpcError(req.ID, backend.ErrCodeInvalidParams, "credentialMode must be 'ephemeral', 'remote-default', or 'remote-profile'"))
		return
	}

	var childEnv []string
	var secretValues []string
	var envKeys []string
	credMode := reqCredMode
	if credMode == "remote-default" && !hasEphemeralCfg {
		credMode = ""
	}
	isolated := false
	cleanupCfg := func() {}

	if hasEphemeral || reqCredMode == "remote-profile" {
		if hasEphemeral {
			isIngress := s.hasInternalSecret(r)
			forwardedProto := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")))
			isLoopback := isLoopbackRemoteAddr(r.RemoteAddr)
			transportOK := (isIngress && forwardedProto != "http") || isLoopback
			if !transportOK {
				writeJSON(w, http.StatusForbidden, rpcError(req.ID, backend.ErrCodeInsufficientTransport, "insufficient_transport_security: ephemeral credentials require HTTPS Ingress or loopback/SSH tunnel"))
				return
			}
		}
		if (hasEphemeralEnv || reqCredMode == "remote-profile") && !adapter.SupportsEphemeralEnv() {
			writeJSON(w, http.StatusForbidden, rpcError(req.ID, backend.ErrCodeUnsupportedBackend, "backend_does_not_support_ephemeral_env: "+agentCfg.Backend))
			return
		}
		if wantsIsolate && !cfg.EphemeralConfigEnabled {
			writeJSON(w, http.StatusForbidden, rpcError(req.ID, backend.ErrCodeEphemeralConfigDisabled, "ephemeral_config_disabled"))
			return
		}
		if cfg.MaxConcurrentEphemeral > 0 {
			s.mu.Lock()
			if s.activeEphemeral >= cfg.MaxConcurrentEphemeral {
				s.mu.Unlock()
				writeJSON(w, http.StatusTooManyRequests, rpcError(req.ID, backend.ErrCodeTooManyEphemeral, "too_many_ephemeral_requests"))
				return
			}
			s.activeEphemeral++
			s.mu.Unlock()
			defer func() {
				s.mu.Lock()
				s.activeEphemeral--
				s.mu.Unlock()
			}()
		}

		isLoopback := isLoopbackRemoteAddr(r.RemoteAddr)
		overrides := map[string]string{}
		if reqCredMode == "remote-profile" {
			resolved, code, rerr := backend.ResolveRemoteProfile(cfg.AgentsHubStateDir, remoteProfileName, agentCfg.Kind)
			if rerr != nil {
				status := http.StatusBadRequest
				if code == backend.ErrCodeRemoteProfileNotFound {
					status = http.StatusNotFound
				}
				writeJSON(w, status, rpcError(req.ID, code, rerr.Error()))
				return
			}
			validated, secrets, vcode, verr := backend.ValidateEphemeralEnv(resolved, true)
			if verr != nil {
				writeJSON(w, http.StatusBadRequest, rpcError(req.ID, vcode, verr.Error()))
				return
			}
			for k, v := range validated {
				overrides[k] = v
				envKeys = append(envKeys, k)
			}
			sort.Strings(envKeys)
			secretValues = append(secretValues, secrets...)
			credMode = "remote-profile"
		} else if hasEphemeralEnv {
			validated, secrets, code, verr := backend.ValidateEphemeralEnv(mergedEnv, isLoopback)
			if verr != nil {
				writeJSON(w, http.StatusBadRequest, rpcError(req.ID, code, verr.Error()))
				return
			}
			for k, v := range validated {
				overrides[k] = v
				envKeys = append(envKeys, k)
			}
			sort.Strings(envKeys)
			secretValues = append(secretValues, secrets...)
			credMode = "ephemeral"
		}
		if hasEphemeralCfg {
			_, cfgEnv, cleanup, code, cerr := backend.PrepareEphemeralConfigDir(s.stateDir, agentCfg.Kind, *p.EphemeralConfig)
			if cerr != nil {
				status := http.StatusBadRequest
				if code == backend.ErrCodeOAuthNotSupported {
					status = http.StatusForbidden
				}
				writeJSON(w, status, rpcError(req.ID, code, cerr.Error()))
				return
			}
			cleanupCfg = cleanup
			defer cleanupCfg()
			for k, v := range cfgEnv {
				overrides[k] = v
			}
			if wantsIsolate {
				isolated = true
			}
			if credMode == "" {
				credMode = "ephemeral"
			}
		}
		childEnv = backend.BuildChildEnv(os.Environ(), overrides)
	}

	timeout := time.Duration(cfg.RequestTimeoutSeconds) * time.Second
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	runKey := p.SessionID
	if runKey == "" {
		runKey = fmt.Sprintf("req-%d", time.Now().UnixNano())
	}
	s.mu.Lock()
	s.activeCancels[runKey] = cancel
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.activeCancels, runKey)
		s.mu.Unlock()
	}()

	started := time.Now()
	maxBytes := cfg.MaxResponseBytes
	if maxBytes <= 0 {
		maxBytes = 8 * 1024 * 1024
	}
	bearerSecret := s.store.GetSecrets().BearerToken
	redactList := make([]string, 0, len(secretValues)+2)
	redactList = append(redactList, secretValues...)
	redactList = append(redactList, bearerSecret, s.internalSecret)
	redact := func(txt string) string {
		return mask.Redact(txt, redactList...)
	}
	wantSSE := strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") &&
		r.URL.Query().Get("stream") != "0"

	if wantSSE {
		flusher, ok := w.(http.Flusher)
		if !ok {
			writeJSON(w, http.StatusInternalServerError, rpcError(req.ID, -32000, "streaming unsupported"))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)

		emitted := 0
		sink := &sseSink{
			w:         w,
			flusher:   flusher,
			sessionID: p.SessionID,
			maxBytes:  maxBytes,
			emitted:   &emitted,
			redact:    redact,
		}
		res, execErr := adapter.Execute(ctx, backend.PromptRequest{
			Cwd: cwd, Prompt: promptText, Mode: mode, SessionID: p.SessionID, Agent: agentCfg, Env: childEnv,
		}, sink)
		dur := time.Since(started).Milliseconds()
		if execErr != nil {
			safeErr := redact(execErr.Error())
			s.store.RecordAudit(model.AuditEvent{
				Action: "session/prompt", Agent: agentID, Mode: mode, DurationMs: dur, Success: false, Detail: safeErr,
				EnvKeys: envKeys, CredentialMode: credMode, RemoteProfile: remoteProfileName, EphemeralIsolated: isolated,
			})
			_ = writeSSE(w, flusher, rpcError(req.ID, -32000, safeErr))
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}
		s.store.RecordAudit(model.AuditEvent{
			Action: "session/prompt", Agent: agentID, Mode: mode, DurationMs: dur, Success: true,
			Detail:  fmt.Sprintf("bytes=%d stop=%s", emitted, res.Stop),
			EnvKeys: envKeys, CredentialMode: credMode, RemoteProfile: remoteProfileName, EphemeralIsolated: isolated,
		})
		_ = writeSSE(w, flusher, map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"result": map[string]any{
				"stopReason": res.Stop,
				"sessionId":  res.SessionID,
				"model":      res.Model,
				"usage":      res.Usage,
			},
		})
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		flusher.Flush()
		return
	}

	// Non-streaming JSON response
	emitted := 0
	var buf strings.Builder
	sink := funcSink(func(text string) error {
		safe := redact(text)
		emitted += len(safe)
		if emitted > maxBytes {
			return errors.New("response exceeded 8 MiB limit")
		}
		buf.WriteString(safe)
		return nil
	})
	res, execErr := adapter.Execute(ctx, backend.PromptRequest{
		Cwd: cwd, Prompt: promptText, Mode: mode, SessionID: p.SessionID, Agent: agentCfg, Env: childEnv,
	}, sink)
	dur := time.Since(started).Milliseconds()
	if execErr != nil {
		safeErr := redact(execErr.Error())
		s.store.RecordAudit(model.AuditEvent{
			Action: "session/prompt", Agent: agentID, Mode: mode, DurationMs: dur, Success: false, Detail: safeErr,
			EnvKeys: envKeys, CredentialMode: credMode, RemoteProfile: remoteProfileName, EphemeralIsolated: isolated,
		})
		writeJSON(w, http.StatusBadGateway, rpcError(req.ID, -32000, safeErr))
		return
	}
	s.store.RecordAudit(model.AuditEvent{
		Action: "session/prompt", Agent: agentID, Mode: mode, DurationMs: dur, Success: true,
		Detail:  fmt.Sprintf("bytes=%d stop=%s", emitted, res.Stop),
		EnvKeys: envKeys, CredentialMode: credMode, RemoteProfile: remoteProfileName, EphemeralIsolated: isolated,
	})
	finalText := res.Text
	if finalText == "" {
		finalText = strings.TrimSpace(buf.String())
	} else {
		finalText = redact(finalText)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"jsonrpc": "2.0",
		"id":      req.ID,
		"result": map[string]any{
			"stopReason": res.Stop,
			"sessionId":  res.SessionID,
			"model":      res.Model,
			"usage":      res.Usage,
			"text":       finalText,
		},
	})
}

type funcSink func(text string) error

func (f funcSink) OnChunk(text string) error { return f(text) }

type sseSink struct {
	w         http.ResponseWriter
	flusher   http.Flusher
	sessionID string
	maxBytes  int
	emitted   *int
	redact    func(string) string
}

func (s *sseSink) OnChunk(text string) error {
	if text == "" {
		return nil
	}
	if s.redact != nil {
		text = s.redact(text)
	}
	ev := map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/update",
		"params": map[string]any{
			"sessionId": s.sessionID,
			"update": map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": text},
			},
		},
	}
	b, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	*s.emitted += len(b)
	if *s.emitted > s.maxBytes {
		return errors.New("response exceeded 8 MiB limit")
	}
	if _, err := fmt.Fprintf(s.w, "data: %s\n\n", b); err != nil {
		return err
	}
	s.flusher.Flush()
	return nil
}

func writeSSE(w http.ResponseWriter, flusher http.Flusher, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
		return err
	}
	flusher.Flush()
	return nil
}

func validateCwd(raw string, allowedRoots []string) (string, error) {
	cwd := strings.TrimSpace(raw)
	if cwd == "" || !filepath.IsAbs(cwd) {
		return "", errors.New("cwd must be an absolute path")
	}
	cleanCwd := filepath.Clean(cwd)
	if resolved, err := filepath.EvalSymlinks(cleanCwd); err == nil {
		cleanCwd = resolved
	}
	for _, root := range allowedRoots {
		cleanRoot := filepath.Clean(root)
		if resolved, err := filepath.EvalSymlinks(cleanRoot); err == nil {
			cleanRoot = resolved
		}
		if cleanCwd == cleanRoot || strings.HasPrefix(cleanCwd, cleanRoot+string(filepath.Separator)) {
			return cleanCwd, nil
		}
	}
	return "", fmt.Errorf("cwd %q is outside allowedRoots", cwd)
}

func findAgent(cfg model.Config, id string) (model.AgentConfig, bool) {
	for _, ag := range cfg.Agents {
		if ag.ID == id || ag.Kind == id {
			return ag, true
		}
	}
	return model.AgentConfig{}, false
}

func rpcError(id any, code int, message string) map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": message},
	}
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
