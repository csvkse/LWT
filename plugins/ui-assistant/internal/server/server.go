package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	uiassistant "linuxwebtool.local/ui-assistant"
	"linuxwebtool.local/ui-assistant/internal/agent"
	"linuxwebtool.local/ui-assistant/internal/attachments"
	"linuxwebtool.local/ui-assistant/internal/audit"
	"linuxwebtool.local/ui-assistant/internal/compact"
	"linuxwebtool.local/ui-assistant/internal/history"
	"linuxwebtool.local/ui-assistant/internal/hitl"
	"linuxwebtool.local/ui-assistant/internal/integration"
	"linuxwebtool.local/ui-assistant/internal/netguard"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/session"
	"linuxwebtool.local/ui-assistant/internal/store"
)

// DefaultHeartbeat is the SSE keepalive interval.
const DefaultHeartbeat = 20 * time.Second

// DefaultDisconnectGrace is how long a session waits for SSE reconnection
// before interrupting an in-flight turn.
const DefaultDisconnectGrace = 60 * time.Second

const (
	maxRequestBodyBytes = 1 << 20
	// maxMessageBodyBytes relaxes the messages endpoint to carry inline base64
	// attachments; all other endpoints keep the 1 MiB limit.
	maxMessageBodyBytes = 8 << 20
	// maxUploadJSONBodyBytes allows base64 overhead for an 8 MiB upload.
	maxUploadJSONBodyBytes  = 12 << 20
	maxUploadMultipartBytes = attachments.MaxUploadBytes + (1 << 20)
)

// Options configures the HTTP + SSE server.
type Options struct {
	Store           *store.Store
	Sessions        *session.Manager
	Audit           *audit.Logger
	Approvals       *hitl.Manager
	Catalog         *policy.Catalog
	Engine          *agent.Engine
	ProviderFactory agent.ProviderFactory
	InternalSecret  string
	ControlToken    string
	Version         string
	UI              fs.FS
	Heartbeat       time.Duration
	ToolTimeout     time.Duration
	RateLimit       int
	RateWindow      time.Duration
	DisconnectGrace time.Duration
	History         *history.Store
	Attachments     *attachments.Store
	MCPHook         integration.Hook
	LocalMCP        agent.LocalMCP
}

// Server exposes the ui-assistant HTTP + SSE contract.
type Server struct {
	opts        Options
	store       *store.Store
	sessions    *session.Manager
	audit       *audit.Logger
	engine      *agent.Engine
	ui          fs.FS
	heartbeat   time.Duration
	version     string
	startedAt   string
	handler     http.Handler
	history     *history.Store
	attachments *attachments.Store
	interop     *integration.Handler
	grace       time.Duration
	discMu      sync.Mutex
	discTimer   map[string]*time.Timer

	modelsMu    sync.Mutex
	modelsCache modelsCacheEntry
}

type modelEntry struct {
	ID            string `json:"id"`
	ContextWindow int    `json:"contextWindow,omitempty"`
}

type modelsCacheEntry struct {
	key       string
	models    []modelEntry
	fetchedAt time.Time
}

// NewServer wires dependencies, defaults and routes.
func NewServer(opts Options) (*Server, error) {
	if opts.Store == nil {
		return nil, errors.New("store is required")
	}
	if opts.Audit == nil {
		return nil, errors.New("audit logger is required")
	}
	if opts.Sessions == nil {
		opts.Sessions = session.NewManager()
	}
	if opts.Catalog == nil {
		opts.Catalog = policy.NewCatalog()
	}
	if opts.Approvals == nil {
		opts.Approvals = hitl.NewManager()
	}
	if opts.Heartbeat <= 0 {
		opts.Heartbeat = DefaultHeartbeat
	}
	if opts.DisconnectGrace <= 0 {
		opts.DisconnectGrace = DefaultDisconnectGrace
	}
	if opts.Version == "" {
		opts.Version = "0.1.0"
	}
	if opts.UI == nil {
		opts.UI = uiassistant.UIAssets
	}
	if opts.Engine == nil {
		opts.Engine = agent.NewEngine(agent.Options{
			Sessions:        opts.Sessions,
			Store:           opts.Store,
			Audit:           opts.Audit,
			Approvals:       opts.Approvals,
			Catalog:         opts.Catalog,
			ProviderFactory: opts.ProviderFactory,
			ToolTimeout:     opts.ToolTimeout,
			RateLimit:       opts.RateLimit,
			RateWindow:      opts.RateWindow,
			LocalMCP:        opts.LocalMCP,
		})
	}
	hook := opts.MCPHook
	if hook == nil && opts.LocalMCP != nil {
		if h, ok := opts.LocalMCP.(integration.Hook); ok {
			hook = h
		}
	}
	hist := opts.History
	if hist == nil && opts.Engine != nil {
		hist = opts.Engine.History()
	}
	if hist == nil {
		h, herr := history.Open(filepath.Join(opts.Store.Dir(), "history.json"))
		if herr != nil {
			return nil, herr
		}
		hist = h
		opts.History = h
	}
	attStore := opts.Attachments
	if attStore == nil {
		attStore = attachments.NewStore(opts.Store.Dir(), 0)
		opts.Attachments = attStore
	}
	s := &Server{
		opts:        opts,
		store:       opts.Store,
		sessions:    opts.Sessions,
		audit:       opts.Audit,
		engine:      opts.Engine,
		ui:          opts.UI,
		heartbeat:   opts.Heartbeat,
		version:     opts.Version,
		startedAt:   time.Now().UTC().Format(time.RFC3339),
		history:     hist,
		attachments: attStore,
		interop: integration.New(integration.Options{
			Store:   opts.Store,
			Audit:   opts.Audit,
			Version: opts.Version,
			Hook:    hook,
		}),
		grace:     opts.DisconnectGrace,
		discTimer: make(map[string]*time.Timer),
	}
	if s.engine != nil {
		s.engine.SetAttachments(attStore)
	}
	s.handler = s.buildRoutes()
	if s.engine != nil {
		s.engine.StartReaper(30 * time.Second)
	}
	return s, nil
}

// ServeHTTP implements http.Handler.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

func (s *Server) buildRoutes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /api/status", s.handleStatus)
	mux.HandleFunc("GET /api/config", s.handleConfigGet)
	mux.HandleFunc("PUT /api/config", s.handleConfigPut)
	mux.HandleFunc("PUT /api/config/secret", s.handleConfigSecret)
	mux.HandleFunc("GET /api/audit", s.handleAudit)
	mux.HandleFunc("GET /api/models", s.handleModels)
	mux.HandleFunc("POST /api/mcp/discover", s.handleMCPDiscover)
	mux.HandleFunc("GET /api/sessions", s.handleSessionList)
	mux.HandleFunc("GET /api/traces", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "traces": s.engine.Traces()})
	})
	mux.HandleFunc("POST /api/sessions", s.handleSessionCreate)
	mux.HandleFunc("GET /api/sessions/{id}", s.handleSessionGet)
	mux.HandleFunc("PATCH /api/sessions/{id}", s.handleSessionRename)
	mux.HandleFunc("DELETE /api/sessions/{id}", s.handleSessionDelete)
	mux.HandleFunc("PUT /api/sessions/{id}/mode", s.handleSessionMode)
	mux.HandleFunc("POST /api/sessions/{id}/compact", s.handleSessionCompact)
	mux.HandleFunc("POST /api/sessions/{id}/rewind", s.handleSessionRewind)
	mux.HandleFunc("POST /api/sessions/{id}/resume", s.handleSessionResume)
	mux.HandleFunc("POST /api/sessions/{id}/fork", s.handleSessionFork)
	mux.HandleFunc("GET /api/sessions/{id}/export", s.handleSessionExport)
	mux.HandleFunc("GET /api/sessions/{id}/context", s.handleSessionContext)
	mux.HandleFunc("POST /api/sessions/{id}/takeover", s.handleSessionTakeover)
	mux.HandleFunc("GET /api/sessions/{id}/events", s.handleSessionEvents)
	mux.HandleFunc("GET /api/sessions/{id}/history", s.handleSessionHistory)
	mux.HandleFunc("POST /api/sessions/{id}/cancel-turn", s.handleSessionCancelTurn)
	mux.HandleFunc("POST /api/sessions/{id}/messages", s.handleSessionMessages)
	mux.HandleFunc("POST /api/sessions/{id}/attachments", s.handleAttachmentUpload)
	mux.HandleFunc("GET /api/sessions/{id}/attachments/{attId}", s.handleAttachmentGet)
	mux.HandleFunc("DELETE /api/sessions/{id}/attachments/{attId}", s.handleAttachmentDelete)
	mux.HandleFunc("GET /api/sessions/{id}/tool-receipt", s.handleReceipt)
	mux.HandleFunc("POST /api/sessions/{id}/tool-received", s.handleReceipt)
	mux.HandleFunc("POST /api/sessions/{id}/tool-results", s.handleSessionToolResults)
	mux.HandleFunc("POST /api/sessions/{id}/approvals/{aid}", s.handleSessionApproval)
	mux.HandleFunc("POST /api/internal/integration/status", s.interop.HandleStatus)
	mux.HandleFunc("POST /api/internal/integration/model/apply", s.interop.HandleModelApply)
	mux.HandleFunc("POST /api/internal/integration/model/restore", s.interop.HandleModelRestore)
	mux.HandleFunc("POST /api/internal/integration/mcp/sync", s.interop.HandleMCPSync)
	mux.HandleFunc("POST /api/internal/integration/mcp/refresh", s.interop.HandleMCPRefresh)
	mux.HandleFunc("POST /api/internal/integration/mcp/clear", s.interop.HandleMCPClear)
	mux.HandleFunc("GET /{$}", s.handleUI)
	mux.HandleFunc("GET /index.html", s.handleUI)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/internal/integration/") {
			if !s.interopAuthorized(r) {
				writeError(w, http.StatusUnauthorized, integration.CodeInteropUnauthorized, "interop authentication required")
				return
			}
		} else if strings.HasPrefix(r.URL.Path, "/api/") {
			if !s.authorized(r) {
				writeError(w, http.StatusUnauthorized, policy.CodeUnauthorized, "authentication required")
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

// interopAuthorized requires the target's own internal secret AND a trusted caller header.
// Platform control tokens and browser sessions are never accepted for integration endpoints.
func (s *Server) interopAuthorized(r *http.Request) bool {
	if s.opts.InternalSecret == "" {
		return false
	}
	secret := r.Header.Get("X-LWT-Internal-Secret")
	if secret == "" || !constantTimeEqual(secret, s.opts.InternalSecret) {
		return false
	}
	return r.Header.Get("X-LWT-Caller-Plugin") == integration.CallerPluginAgentsHub
}

func constantTimeEqual(a, b string) bool {
	ha := sha256.Sum256([]byte(a))
	hb := sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(ha[:], hb[:]) == 1
}

func (s *Server) authorized(r *http.Request) bool {
	if s.opts.InternalSecret != "" {
		if got := r.Header.Get("X-LWT-Internal-Secret"); got != "" && constantTimeEqual(got, s.opts.InternalSecret) {
			return true
		}
	}
	if s.opts.ControlToken == "" {
		return false
	}
	if tok := r.Header.Get("X-Control-Token"); tok != "" && constantTimeEqual(tok, s.opts.ControlToken) {
		return true
	}
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
		tok := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
		if tok != "" && constantTimeEqual(tok, s.opts.ControlToken) {
			return true
		}
	}
	return false
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{"code": code, "message": message},
	})
}

func decodeBody(w http.ResponseWriter, r *http.Request, dst any) error {
	return decodeBodyLimit(w, r, dst, maxRequestBodyBytes)
}

func decodeBodyLimit(w http.ResponseWriter, r *http.Request, dst any, limit int64) error {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("request body must contain a single JSON value")
	}
	return nil
}

func writeDecodeError(w http.ResponseWriter, err error) {
	var mbe *http.MaxBytesError
	if errors.As(err, &mbe) {
		writeError(w, http.StatusRequestEntityTooLarge, "REQUEST_TOO_LARGE", "request body exceeds limit")
		return
	}
	if errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
}

func writeAttachmentError(w http.ResponseWriter, err error) bool {
	var ae *attachments.Error
	if errors.As(err, &ae) {
		writeError(w, ae.Status, ae.Code, ae.Message)
		return true
	}
	return false
}

func actorFrom(r *http.Request) string {
	a := strings.TrimSpace(r.Header.Get("X-LWT-Auth-User"))
	if len(a) > 120 {
		a = a[:120]
	}
	return a
}

func resolveClientID(r *http.Request, bodyClientID string) string {
	if v := strings.TrimSpace(bodyClientID); v != "" {
		return v
	}
	if v := strings.TrimSpace(r.URL.Query().Get("clientId")); v != "" {
		return v
	}
	return strings.TrimSpace(r.Header.Get("X-LWT-Client-Id"))
}

func statusForCode(code string) int {
	switch code {
	case policy.CodeUnauthorized:
		return http.StatusUnauthorized
	case policy.CodeSessionNotFound, policy.CodeApprovalNotFound, policy.CodeUnknownToolCall, attachments.CodeNotFound:
		return http.StatusNotFound
	case attachments.CodeTooLarge:
		return http.StatusRequestEntityTooLarge
	case attachments.CodeLimit:
		return http.StatusTooManyRequests
	case policy.CodeSessionLocked, policy.CodeSessionBusy, policy.CodeSessionClosed,
		policy.CodeApprovalMismatch, policy.CodeApprovalExpired, policy.CodeApprovalConsumed,
		policy.CodeStrongConfirmReq, "APPROVAL_DENIED", "APPROVAL_DECIDED":
		return http.StatusConflict
	case policy.CodeInternalError:
		return http.StatusInternalServerError
	default:
		return http.StatusBadRequest
	}
}

func writeAgentError(w http.ResponseWriter, err error) {
	var ae *agent.Error
	if errors.As(err, &ae) {
		writeError(w, statusForCode(ae.Code), ae.Code, ae.Message)
		return
	}
	writeError(w, http.StatusInternalServerError, policy.CodeInternalError, "internal error")
}

func (s *Server) loadSession(w http.ResponseWriter, id, clientID string) (*session.Session, bool) {
	sess, ok := s.sessions.Get(id)
	if !ok {
		writeError(w, http.StatusNotFound, policy.CodeSessionNotFound, "session not found")
		return nil, false
	}
	if err := sess.ValidateLease(clientID); err != nil {
		switch {
		case errors.Is(err, session.ErrClientIDRequired):
			writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
		case errors.Is(err, session.ErrSessionLocked):
			writeError(w, http.StatusConflict, policy.CodeSessionLocked, "session is controlled by another tab")
		default:
			writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
		}
		return nil, false
	}
	return sess, true
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"version":       s.version,
		"policyVersion": policy.Version,
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"version":        s.version,
		"policyVersion":  policy.Version,
		"hasModelKey":    s.store.HasAPIKey(),
		"activeSessions": s.sessions.Count(),
		"startedAt":      s.startedAt,
	})
}

func (s *Server) handleConfigGet(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.store.ConfigView())
}

func (s *Server) handleConfigPut(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Provider                *string      `json:"provider"`
		BaseURL                 *string      `json:"baseUrl"`
		Model                   *string      `json:"model"`
		Temperature             *float64     `json:"temperature"`
		MaxOutputTokens         *int         `json:"maxOutputTokens"`
		TopP                    *float64     `json:"topP"`
		ReasoningEffort         *string      `json:"reasoningEffort"`
		CustomSystemPrompt      *string      `json:"customSystemPrompt"`
		AllowR3                 *bool        `json:"allowR3"`
		AllowAutoApprove        *bool        `json:"allowAutoApprove"`
		AllowLoopbackUpstream   *bool        `json:"allowLoopbackUpstream"`
		DisabledToolGroups      *[]string    `json:"disabledToolGroups"`
		MaxSteps                *int         `json:"maxSteps"`
		RequestTimeoutSec       *int         `json:"requestTimeoutSec"`
		ToolTimeoutSec          *int         `json:"toolTimeoutSec"`
		ApprovalTimeoutSec      *int         `json:"approvalTimeoutSec"`
		MaxRetries              *int         `json:"maxRetries"`
		ToolResultMaxBytes      *int         `json:"toolResultMaxBytes"`
		ContextWindow           *int         `json:"contextWindow"`
		AutoCompactEnabled      *bool        `json:"autoCompactEnabled"`
		AutoCompactThresholdPct *int         `json:"autoCompactThresholdPct"`
		CompactKeepRecentTurns  *int         `json:"compactKeepRecentTurns"`
		CompactStrategy         *string      `json:"compactStrategy"`
		SessionIdleTTLMin       *int         `json:"sessionIdleTtlMin"`
		DefaultMode             *policy.Mode `json:"defaultMode"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	view, err := s.store.Update(store.ConfigUpdate{
		Provider:                body.Provider,
		BaseURL:                 body.BaseURL,
		Model:                   body.Model,
		Temperature:             body.Temperature,
		MaxOutputTokens:         body.MaxOutputTokens,
		TopP:                    body.TopP,
		ReasoningEffort:         body.ReasoningEffort,
		CustomSystemPrompt:      body.CustomSystemPrompt,
		AllowR3:                 body.AllowR3,
		AllowAutoApprove:        body.AllowAutoApprove,
		AllowLoopbackUpstream:   body.AllowLoopbackUpstream,
		DisabledToolGroups:      body.DisabledToolGroups,
		MaxSteps:                body.MaxSteps,
		RequestTimeoutSec:       body.RequestTimeoutSec,
		ToolTimeoutSec:          body.ToolTimeoutSec,
		ApprovalTimeoutSec:      body.ApprovalTimeoutSec,
		MaxRetries:              body.MaxRetries,
		ToolResultMaxBytes:      body.ToolResultMaxBytes,
		ContextWindow:           body.ContextWindow,
		AutoCompactEnabled:      body.AutoCompactEnabled,
		AutoCompactThresholdPct: body.AutoCompactThresholdPct,
		CompactKeepRecentTurns:  body.CompactKeepRecentTurns,
		CompactStrategy:         body.CompactStrategy,
		SessionIdleTTLMin:       body.SessionIdleTTLMin,
		DefaultMode:             body.DefaultMode,
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidConfig, policy.RedactString(err.Error()))
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleConfigSecret(w http.ResponseWriter, r *http.Request) {
	var body struct {
		APIKey string `json:"apiKey"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	if err := s.store.SetAPIKey(body.APIKey); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidConfig, policy.RedactString(err.Error()))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleAudit(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			if n < 1 {
				n = 1
			}
			if n > 500 {
				n = 500
			}
			limit = n
		}
	}
	sessionID := strings.TrimSpace(r.URL.Query().Get("sessionId"))
	entries, err := s.audit.Read(limit, sessionID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, policy.CodeInternalError, "failed to read audit log")
		return
	}
	if entries == nil {
		entries = []audit.Entry{}
	}
	for i := range entries {
		if entries[i].ArgsSummary != "" {
			redacted := policy.RedactJSON([]byte(entries[i].ArgsSummary))
			entries[i].ArgsSummary, _ = policy.TruncateString(string(redacted), audit.MaxArgsBytes)
		}
	}
	writeJSON(w, http.StatusOK, entries)
}

func (s *Server) handleSessionCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ClientID string      `json:"clientId"`
		Mode     policy.Mode `json:"mode"`
		Title    string      `json:"title"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	if clientID == "" {
		writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
		return
	}
	mode := body.Mode
	if mode == "" {
		mode = s.store.Config().DefaultMode
	}
	sess, err := s.sessions.Create(clientID, mode, body.Title, actorFrom(r))
	if err != nil {
		switch {
		case errors.Is(err, session.ErrClientIDRequired):
			writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
		case errors.Is(err, session.ErrInvalidMode):
			writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "mode must be read_only, read_write or auto_approve")
		default:
			writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid session request")
		}
		return
	}
	if cfg := s.store.Config(); cfg.SessionIdleTTLMin > 0 {
		sess.TouchTTL(time.Duration(cfg.SessionIdleTTLMin) * time.Minute)
	}
	writeJSON(w, http.StatusCreated, sess.Snapshot())
}

func (s *Server) handleSessionGet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	clientID := resolveClientID(r, "")
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, sess.Snapshot())
}

func (s *Server) handleSessionDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	clientID := resolveClientID(r, "")
	purge := false
	switch strings.ToLower(strings.TrimSpace(r.URL.Query().Get("purge"))) {
	case "1", "true", "yes":
		purge = true
	}
	if live, isLive := s.sessions.Get(id); isLive {
		if err := live.ValidateLease(clientID); err != nil {
			switch {
			case errors.Is(err, session.ErrClientIDRequired):
				writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
			case errors.Is(err, session.ErrSessionLocked):
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, "session is controlled by another tab")
			default:
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
			}
			return
		}
		s.engine.CancelSession(live, "session_closed")
		s.sessions.Delete(id)
	} else {
		_, hasHist := s.history.Get(id)
		_, hasTS := s.engine.Transcript().Get(id)
		if !purge || (!hasHist && !hasTS) {
			writeError(w, http.StatusNotFound, policy.CodeSessionNotFound, "session not found")
			return
		}
	}
	if purge {
		if err := s.history.Delete(id); err != nil {
			writeError(w, http.StatusInternalServerError, policy.CodeInternalError, "failed to purge session history")
			return
		}
		_ = s.engine.Transcript().Delete(id)
		if s.attachments != nil {
			_ = s.attachments.PurgeSession(id)
		}
		s.engine.EvictSessionState(id)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleSessionMode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID string      `json:"clientId"`
		Mode     policy.Mode `json:"mode"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	snap, err := s.engine.SetMode(sess, clientID, body.Mode)
	if err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSessionTakeover(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID string `json:"clientId"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	if clientID == "" {
		writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
		return
	}
	sess, ok := s.sessions.Get(id)
	if !ok {
		writeError(w, http.StatusNotFound, policy.CodeSessionNotFound, "session not found")
		return
	}
	previous := sess.Snapshot().ControllerClientID
	if err := sess.Takeover(clientID); err != nil {
		switch {
		case errors.Is(err, session.ErrClientIDRequired):
			writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
		case errors.Is(err, session.ErrSessionClosed):
			writeError(w, http.StatusConflict, policy.CodeSessionClosed, "session is closed")
		default:
			writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "takeover failed")
		}
		return
	}
	if previous != clientID {
		_, _ = s.engine.InterruptTurn(sess, clientID, "takeover")
	}
	_ = s.audit.Append(audit.Entry{
		SessionID: sess.ID, Actor: actorFrom(r), Mode: string(sess.GetMode()), Tool: "takeover",
		Result:   "ok",
		ClientID: clientID,
	})
	writeJSON(w, http.StatusOK, sess.Snapshot())
}

func sseEnvelope(eventType, sessionID string, payload map[string]any) []byte {
	data := make(map[string]any, len(payload)+3)
	for k, v := range payload {
		data[k] = v
	}
	data["type"] = eventType
	data["sessionId"] = sessionID
	data["ts"] = time.Now().UTC().Format(time.RFC3339Nano)
	b, err := json.Marshal(data)
	if err != nil {
		b = []byte(`{"type":"error","code":"INTERNAL_ERROR","message":"event encoding failed"}`)
	}
	return []byte("event: " + eventType + "\ndata: " + string(b) + "\n\n")
}

func (s *Server) handleSessionEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	clientID := resolveClientID(r, "")
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, policy.CodeInternalError, "streaming unsupported")
		return
	}
	sub, err := sess.SubscribeController(clientID, r.URL.Query().Get("delivery") == "1")
	if err != nil {
		writeError(w, http.StatusConflict, policy.CodeSessionClosed, "session is closed")
		return
	}
	s.cancelDisconnectGrace(id)
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	if _, err := w.Write(sseEnvelope("hello", id, map[string]any{"session": sess.Snapshot()})); err != nil {
		return
	}
	flusher.Flush()

	go s.engine.ProbeBrowser(r.Context(), sess, clientID)
	ticker := time.NewTicker(s.heartbeat)
	defer ticker.Stop()
	defer func() {
		remaining := sess.Unsubscribe(sub)
		if remaining == 0 && sess.GetState() != session.StateCancelled {
			s.scheduleDisconnectGrace(id)
		}
	}()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-sub.Done:
			if sess.ValidateLease(clientID) != nil {
				return
			}
			for {
				select {
				case ev := <-sub.Events:
					if sess.ValidateLease(clientID) != nil {
						return
					}
					if _, err := w.Write(sseEnvelope(ev.Type, id, ev.Payload)); err != nil {
						return
					}
					flusher.Flush()
					continue
				default:
				}
				return
			}
		case ev := <-sub.Events:
			if sess.ValidateLease(clientID) != nil {
				return
			}
			if _, err := w.Write(sseEnvelope(ev.Type, id, ev.Payload)); err != nil {
				return
			}
			flusher.Flush()
		case <-ticker.C:
			if _, err := w.Write([]byte(": heartbeat\n\n")); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

type messageAttachmentInput struct {
	AttachmentID string `json:"attachmentId"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
	Mime         string `json:"mime"`
	Size         int    `json:"size"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
	SHA256       string `json:"sha256"`
	DataURL      string `json:"dataUrl"`
	Text         string `json:"text"`
}

func (s *Server) resolveMessageAttachments(sessionID string, inline []messageAttachmentInput, ids []string) ([]agent.Attachment, error) {
	total := len(inline) + len(ids)
	if total > attachments.MaxPerMessage {
		return nil, &attachments.Error{Status: http.StatusTooManyRequests, Code: attachments.CodeLimit, Message: "too many attachments (max 4 per message)"}
	}
	out := make([]agent.Attachment, 0, total)
	loadStored := func(attID string) error {
		meta, data, err := s.attachments.Get(sessionID, attID)
		if err != nil {
			return err
		}
		out = append(out, agent.Attachment{Meta: meta, Data: data})
		return nil
	}
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" {
			return nil, &attachments.Error{Status: http.StatusBadRequest, Code: policy.CodeInvalidRequest, Message: "attachmentId is required"}
		}
		if err := loadStored(id); err != nil {
			return nil, err
		}
	}
	for _, in := range inline {
		if strings.TrimSpace(in.AttachmentID) != "" {
			if err := loadStored(strings.TrimSpace(in.AttachmentID)); err != nil {
				return nil, err
			}
			continue
		}
		kind := strings.ToLower(strings.TrimSpace(in.Kind))
		if kind == "" {
			if strings.TrimSpace(in.DataURL) != "" {
				kind = "image"
			} else {
				kind = "text"
			}
		}
		var raw []byte
		var mime string
		switch kind {
		case "image":
			rawText := strings.TrimSpace(in.DataURL)
			if rawText == "" {
				return nil, &attachments.Error{Status: http.StatusBadRequest, Code: attachments.CodeUnsupported, Message: "image attachment requires a base64 dataUrl"}
			}
			m, data, err := attachments.ParseDataURL(rawText)
			if err != nil {
				return nil, err
			}
			if declared := strings.TrimSpace(in.Mime); declared != "" && !strings.EqualFold(declared, m) {
				return nil, &attachments.Error{Status: http.StatusBadRequest, Code: attachments.CodeMagicMismatch, Message: "declared image MIME does not match data URL"}
			}
			mime = m
			raw = data
		case "text":
			raw = []byte(in.Text)
			mime = strings.TrimSpace(in.Mime)
			if mime == "" {
				mime = "text/plain"
			}
		default:
			return nil, &attachments.Error{Status: http.StatusBadRequest, Code: attachments.CodeUnsupported, Message: "unsupported attachment kind"}
		}
		meta, err := s.attachments.Put(sessionID, in.Name, mime, raw)
		if err != nil {
			return nil, err
		}
		storedMeta, storedData, err := s.attachments.Get(sessionID, meta.ID)
		if err != nil {
			return nil, err
		}
		out = append(out, agent.Attachment{Meta: storedMeta, Data: storedData})
	}
	return out, nil
}

func (s *Server) handleSessionMessages(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID      string                   `json:"clientId"`
		Text          string                   `json:"text"`
		Page          *agent.PageContext       `json:"page,omitempty"`
		Attachments   []messageAttachmentInput `json:"attachments,omitempty"`
		AttachmentIDs []string                 `json:"attachmentIds,omitempty"`
	}
	if err := decodeBodyLimit(w, r, &body, maxMessageBodyBytes); err != nil {
		writeDecodeError(w, err)
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	var page agent.PageContext
	if body.Page != nil {
		page = *body.Page
	}
	atts, err := s.resolveMessageAttachments(id, body.Attachments, body.AttachmentIDs)
	if err != nil {
		if writeAttachmentError(w, err) {
			return
		}
		writeAgentError(w, err)
		return
	}
	if err := s.engine.StartTurnWithAttachments(sess, clientID, body.Text, page, atts); err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"accepted": true})
}

// loadSessionForAttachment validates the session lease when the session is
// live; persisted sessions rely on platform authentication for history replay.
func (s *Server) loadSessionForAttachment(w http.ResponseWriter, id, clientID string) bool {
	if live, ok := s.sessions.Get(id); ok {
		if err := live.ValidateLease(clientID); err != nil {
			switch {
			case errors.Is(err, session.ErrClientIDRequired):
				writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
			default:
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
			}
			return false
		}
	}
	return true
}

func (s *Server) handleAttachmentUpload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "multipart/form-data") {
		s.handleAttachmentUploadMultipart(w, r, id)
		return
	}
	var body struct {
		ClientID string `json:"clientId"`
		Name     string `json:"name"`
		Mime     string `json:"mime"`
		Data     string `json:"data"`
		DataURL  string `json:"dataUrl"`
	}
	if err := decodeBodyLimit(w, r, &body, maxUploadJSONBodyBytes); err != nil {
		writeDecodeError(w, err)
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	if _, ok := s.loadSession(w, id, clientID); !ok {
		return
	}
	var raw []byte
	mime := strings.TrimSpace(body.Mime)
	if strings.HasPrefix(strings.TrimSpace(body.DataURL), "data:") {
		m, data, err := attachments.ParseDataURL(body.DataURL)
		if err != nil {
			writeAttachmentError(w, err)
			return
		}
		mime, raw = m, data
	} else {
		encoded := strings.TrimSpace(body.Data)
		if encoded == "" {
			writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "data or dataUrl is required")
			return
		}
		if len(encoded) > base64.StdEncoding.EncodedLen(attachments.MaxUploadBytes)+4 {
			writeError(w, http.StatusRequestEntityTooLarge, attachments.CodeTooLarge, "attachment exceeds 8 MiB limit")
			return
		}
		decoded, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "data must be valid base64")
			return
		}
		raw = decoded
	}
	meta, err := s.attachments.Put(id, body.Name, mime, raw)
	if err != nil {
		writeAttachmentError(w, err)
		return
	}
	s.auditAttachment(r, id, "attachment_upload", meta)
	writeJSON(w, http.StatusCreated, meta)
}

func (s *Server) handleAttachmentUploadMultipart(w http.ResponseWriter, r *http.Request, id string) {
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadMultipartBytes)
	if err := r.ParseMultipartForm(maxUploadMultipartBytes); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, attachments.CodeTooLarge, "upload exceeds 8 MiB limit")
			return
		}
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid multipart upload")
		return
	}
	clientID := resolveClientID(r, r.FormValue("clientId"))
	if _, ok := s.loadSession(w, id, clientID); !ok {
		return
	}
	files := r.MultipartForm.File["file"]
	if len(files) == 0 {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "multipart field 'file' is required")
		return
	}
	if len(files) > attachments.MaxPerMessage {
		writeError(w, http.StatusTooManyRequests, attachments.CodeLimit, "too many attachments (max 4 per upload)")
		return
	}
	metas := make([]attachments.Meta, 0, len(files))
	for _, fh := range files {
		if fh.Size > attachments.MaxUploadBytes {
			writeError(w, http.StatusRequestEntityTooLarge, attachments.CodeTooLarge, "attachment exceeds 8 MiB limit")
			return
		}
		f, err := fh.Open()
		if err != nil {
			writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "failed to read upload")
			return
		}
		data, rerr := io.ReadAll(io.LimitReader(f, attachments.MaxUploadBytes+1))
		_ = f.Close()
		if rerr != nil {
			writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "failed to read upload")
			return
		}
		if len(data) > attachments.MaxUploadBytes {
			writeError(w, http.StatusRequestEntityTooLarge, attachments.CodeTooLarge, "attachment exceeds 8 MiB limit")
			return
		}
		meta, perr := s.attachments.Put(id, fh.Filename, fh.Header.Get("Content-Type"), data)
		if perr != nil {
			writeAttachmentError(w, perr)
			return
		}
		s.auditAttachment(r, id, "attachment_upload", meta)
		metas = append(metas, meta)
	}
	if len(metas) == 1 {
		writeJSON(w, http.StatusCreated, metas[0])
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"attachments": metas})
}

func (s *Server) auditAttachment(r *http.Request, sessionID, tool string, meta attachments.Meta) {
	sha := meta.SHA256
	if len(sha) > 12 {
		sha = sha[:12]
	}
	summary := fmt.Sprintf(`{"id":%q,"kind":%q,"mime":%q,"size":%d,"sha256Prefix":%q}`,
		meta.ID, meta.Kind, meta.Mime, meta.Size, sha)
	_ = s.audit.Append(audit.Entry{
		SessionID: sessionID, Actor: actorFrom(r), Mode: "read_only",
		Tool: tool, Result: "ok", ClientID: resolveClientID(r, ""), ArgsSummary: summary,
	})
}

func contentDispositionInline(name string) string {
	return "inline; filename*=UTF-8''" + url.PathEscape(name)
}

func contentDispositionAttachment(name string) string {
	return "attachment; filename*=UTF-8''" + url.PathEscape(name)
}

func (s *Server) handleAttachmentGet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	attID := r.PathValue("attId")
	clientID := resolveClientID(r, "")
	if !s.loadSessionForAttachment(w, id, clientID) {
		return
	}
	meta, data, err := s.attachments.Get(id, attID)
	if err != nil {
		if writeAttachmentError(w, err) {
			return
		}
		writeError(w, http.StatusNotFound, attachments.CodeNotFound, "attachment not found or expired")
		return
	}
	var body []byte
	ctype := "text/plain; charset=utf-8"
	if meta.Kind == "image" {
		mime := attachments.DetectImageMime(data)
		if mime == "" || mime != meta.Mime {
			writeError(w, http.StatusNotFound, attachments.CodeNotFound, "attachment not found or expired")
			return
		}
		body = data
		ctype = mime
		w.Header().Set("Content-Disposition", contentDispositionInline(meta.Name))
	} else {
		text, _, terr := attachments.ExtractText(meta, data)
		if terr != nil {
			writeError(w, http.StatusNotFound, attachments.CodeNotFound, "attachment not found or expired")
			return
		}
		body = []byte(text)
		w.Header().Set("Content-Disposition", contentDispositionAttachment(meta.Name))
	}
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("Content-Length", strconv.Itoa(len(body)))
	h.Set("Cache-Control", "private, max-age=3600")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func (s *Server) handleAttachmentDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	attID := r.PathValue("attId")
	clientID := resolveClientID(r, "")
	if !s.loadSessionForAttachment(w, id, clientID) {
		return
	}
	if !attachments.ValidateAttID(attID) {
		writeError(w, http.StatusNotFound, attachments.CodeNotFound, "attachment not found or expired")
		return
	}
	var meta attachments.Meta
	if m, merr := s.attachments.Meta(id, attID); merr == nil {
		meta = m
	}
	if err := s.attachments.Delete(id, attID); err != nil {
		writeAttachmentError(w, err)
		return
	}
	if meta.ID != "" {
		s.auditAttachment(r, id, "attachment_delete", meta)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleReceipt(w http.ResponseWriter, r *http.Request) {
	client := resolveClientID(r, "")
	sess, ok := s.loadSession(w, r.PathValue("id"), client)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	state := s.engine.Receipt(sess, client, r.URL.Query().Get("deliveryId"), r.Method == "POST")
	writeJSON(w, http.StatusOK, map[string]string{"state": state})
}

func (s *Server) handleSessionToolResults(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		DeliveryID string           `json:"deliveryId,omitempty"`
		ClientID   string           `json:"clientId"`
		CallID     string           `json:"callId"`
		OK         bool             `json:"ok"`
		Data       json.RawMessage  `json:"data,omitempty"`
		Error      *agent.ToolError `json:"error,omitempty"`
		Meta       map[string]any   `json:"meta,omitempty"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	if err := s.engine.SubmitToolResult(sess, clientID, agent.ToolResult{
		DeliveryID: body.DeliveryID, CallID: body.CallID,
		OK:    body.OK,
		Data:  body.Data,
		Error: body.Error,
		Meta:  body.Meta,
	}); err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"accepted": true})
}

func (s *Server) handleSessionApproval(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	approvalID := r.PathValue("aid")
	var body struct {
		ClientID      string `json:"clientId"`
		CallID        string `json:"callId"`
		ArgsHash      string `json:"argsHash"`
		Approved      bool   `json:"approved"`
		StrongConfirm bool   `json:"strongConfirm"`
		Reason        string `json:"reason"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	res, err := s.engine.SubmitApproval(sess, clientID, approvalID, hitl.Decision{
		CallID:        body.CallID,
		ArgsHash:      body.ArgsHash,
		Approved:      body.Approved,
		StrongConfirm: body.StrongConfirm,
		Reason:        body.Reason,
	})
	if err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) scheduleDisconnectGrace(id string) {
	s.discMu.Lock()
	if _, exists := s.discTimer[id]; exists {
		s.discMu.Unlock()
		return
	}
	s.discTimer[id] = time.AfterFunc(s.grace, func() {
		s.discMu.Lock()
		delete(s.discTimer, id)
		s.discMu.Unlock()
		sess, ok := s.sessions.Get(id)
		if !ok || sess.ActiveSubscribers() > 0 || sess.GetState() == session.StateCancelled {
			return
		}
		s.engine.OnDisconnectGraceExpired(id)
	})
	s.discMu.Unlock()
}

func (s *Server) cancelDisconnectGrace(id string) {
	s.discMu.Lock()
	if t, ok := s.discTimer[id]; ok {
		t.Stop()
		delete(s.discTimer, id)
	}
	s.discMu.Unlock()
}

func (s *Server) handleSessionCancelTurn(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID string `json:"clientId"`
	}
	if err := decodeBody(w, r, &body); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	interrupted, err := s.engine.InterruptTurn(sess, clientID, "user_cancelled")
	if err != nil {
		writeAgentError(w, err)
		return
	}
	if !interrupted {
		writeJSON(w, http.StatusOK, map[string]any{"alreadyIdle": true, "state": string(sess.GetState())})
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"cancelled": true, "state": string(sess.GetState())})
}

type historyMessage = history.Record

type sessionHistoryView struct {
	SessionID string           `json:"sessionId"`
	Title     string           `json:"title,omitempty"`
	Mode      string           `json:"mode,omitempty"`
	State     string           `json:"state,omitempty"`
	CreatedAt string           `json:"createdAt,omitempty"`
	UpdatedAt string           `json:"updatedAt,omitempty"`
	LastSeq   int64            `json:"lastSeq"`
	Messages  []historyMessage `json:"messages"`
}

func (s *Server) handleSessionHistory(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	clientID := resolveClientID(r, "")
	live, isLive := s.sessions.Get(id)
	if isLive {
		if err := live.ValidateLease(clientID); err != nil {
			switch {
			case errors.Is(err, session.ErrClientIDRequired):
				writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
			default:
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
			}
			return
		}
	}
	rec, found := s.history.Get(id)
	if !isLive && !found {
		writeError(w, http.StatusNotFound, policy.CodeSessionNotFound, "session not found")
		return
	}
	view := sessionHistoryView{SessionID: id, Messages: []historyMessage{}}
	if found {
		view.Title = rec.Title
		view.Mode = rec.Mode
		view.State = rec.State
		view.CreatedAt = rec.CreatedAt
		view.UpdatedAt = rec.UpdatedAt
		view.Messages = rec.Records
		if view.Messages == nil {
			view.Messages = []historyMessage{}
		}
		for _, m := range rec.Records {
			if m.Seq > view.LastSeq {
				view.LastSeq = m.Seq
			}
		}
	}
	if isLive {
		snap := live.Snapshot()
		view.State = string(snap.State)
		view.Mode = string(snap.Mode)
		if snap.Title != "" {
			view.Title = snap.Title
		}
		if view.CreatedAt == "" {
			view.CreatedAt = snap.CreatedAt
		}
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleSessionList(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			if n < 1 {
				n = 1
			}
			if n > 100 {
				n = 100
			}
			limit = n
		}
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	var summaries []history.Summary
	if q != "" {
		summaries = s.history.Search(q, 100)
	} else {
		summaries = s.history.List(limit)
	}
	byID := make(map[string]int, len(summaries))
	for i, sum := range summaries {
		byID[sum.SessionID] = i
	}
	lowerQ := strings.ToLower(q)
	for _, snap := range s.sessions.List() {
		if idx, ok := byID[snap.SessionID]; ok {
			summaries[idx].State = string(snap.State)
			summaries[idx].Mode = string(snap.Mode)
			if snap.Title != "" {
				summaries[idx].Title = snap.Title
			}
			continue
		}
		if lowerQ != "" && !strings.Contains(strings.ToLower(snap.Title), lowerQ) && !strings.Contains(strings.ToLower(snap.SessionID), lowerQ) {
			continue
		}
		summaries = append(summaries, history.Summary{
			SessionID: snap.SessionID, Title: snap.Title, Mode: string(snap.Mode),
			State: string(snap.State), ControllerClientID: snap.ControllerClientID,
			CreatedAt: snap.CreatedAt, UpdatedAt: snap.CreatedAt,
		})
		byID[snap.SessionID] = len(summaries) - 1
	}
	sort.SliceStable(summaries, func(i, j int) bool {
		if summaries[i].UpdatedAt != summaries[j].UpdatedAt {
			return summaries[i].UpdatedAt > summaries[j].UpdatedAt
		}
		return summaries[i].SessionID < summaries[j].SessionID
	})
	if len(summaries) > limit {
		summaries = summaries[:limit]
	}
	if summaries == nil {
		summaries = []history.Summary{}
	}
	writeJSON(w, http.StatusOK, summaries)
}

func (s *Server) handleSessionRename(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID string `json:"clientId"`
		Title    string `json:"title"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	title := strings.TrimSpace(body.Title)
	if title == "" || utf8.RuneCountInString(title) > 120 {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "title must be non-empty and <= 120 characters")
		return
	}
	title = policy.RedactString(title)
	clientID := resolveClientID(r, body.ClientID)
	if live, ok := s.sessions.Get(id); ok {
		if err := live.ValidateLease(clientID); err != nil {
			switch {
			case errors.Is(err, session.ErrClientIDRequired):
				writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
			case errors.Is(err, session.ErrSessionLocked):
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, "session is controlled by another tab")
			default:
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
			}
			return
		}
		live.SetTitle(title)
		_ = s.history.SetTitle(id, title)
		_ = s.engine.Transcript().SetTitle(id, title)
		_ = s.audit.Append(audit.Entry{SessionID: id, Actor: actorFrom(r), Mode: string(live.GetMode()), Tool: "session_rename", Result: "ok", ClientID: clientID})
		writeJSON(w, http.StatusOK, live.Snapshot())
		return
	}
	_, hasHist := s.history.Get(id)
	_, hasTS := s.engine.Transcript().Get(id)
	if !hasHist && !hasTS {
		writeError(w, http.StatusNotFound, policy.CodeSessionNotFound, "session not found")
		return
	}
	_ = s.history.SetTitle(id, title)
	_ = s.engine.Transcript().SetTitle(id, title)
	_ = s.audit.Append(audit.Entry{SessionID: id, Actor: actorFrom(r), Tool: "session_rename", Result: "ok", ClientID: clientID})
	writeJSON(w, http.StatusOK, map[string]any{"sessionId": id, "title": title})
}

func (s *Server) handleSessionCompact(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID        string `json:"clientId"`
		Instructions    string `json:"instructions"`
		Strategy        string `json:"strategy"`
		KeepRecentTurns *int   `json:"keepRecentTurns"`
	}
	if err := decodeBody(w, r, &body); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	res, err := s.engine.Compact(r.Context(), sess, clientID, agent.CompactRequest{
		Instructions:    body.Instructions,
		Strategy:        body.Strategy,
		KeepRecentTurns: body.KeepRecentTurns,
	})
	if err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSessionRewind(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID      string `json:"clientId"`
		KeepUserTurns *int   `json:"keepUserTurns"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	if body.KeepUserTurns == nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "keepUserTurns is required")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, ok := s.loadSession(w, id, clientID)
	if !ok {
		return
	}
	res, err := s.engine.Rewind(sess, clientID, *body.KeepUserTurns)
	if err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSessionResume(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID string `json:"clientId"`
		Takeover bool   `json:"takeover"`
	}
	if err := decodeBody(w, r, &body); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	sess, err := s.engine.Resume(id, clientID, actorFrom(r), body.Takeover)
	if err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, sess.Snapshot())
}

func (s *Server) handleSessionFork(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ClientID string `json:"clientId"`
		Title    string `json:"title"`
	}
	if err := decodeBody(w, r, &body); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	clientID := resolveClientID(r, body.ClientID)
	if clientID == "" {
		writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
		return
	}
	var src *session.Session
	if _, live := s.sessions.Get(id); live {
		loaded, ok := s.loadSession(w, id, clientID)
		if !ok {
			return
		}
		src = loaded
	} else {
		resumed, err := s.engine.Resume(id, clientID, actorFrom(r), false)
		if err != nil {
			writeAgentError(w, err)
			return
		}
		src = resumed
	}
	clone, err := s.engine.Fork(src, clientID, body.Title)
	if err != nil {
		writeAgentError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, clone.Snapshot())
}

func safeExportName(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "session"
	}
	return b.String()
}

func (s *Server) handleSessionExport(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	clientID := resolveClientID(r, "")
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "md"
	}
	if format != "md" && format != "json" {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "format must be md or json")
		return
	}
	live, isLive := s.sessions.Get(id)
	if isLive {
		if err := live.ValidateLease(clientID); err != nil {
			switch {
			case errors.Is(err, session.ErrClientIDRequired):
				writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
			case errors.Is(err, session.ErrSessionLocked):
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, "session is controlled by another tab")
			default:
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
			}
			return
		}
	}
	rec, hasHist := s.history.Get(id)
	ts, hasTS := s.engine.Transcript().Get(id)
	if !isLive && !hasHist && !hasTS {
		writeError(w, http.StatusNotFound, policy.CodeSessionNotFound, "session not found")
		return
	}
	title, mode, state := "", "", ""
	createdAt, updatedAt := "", ""
	if hasHist {
		title, mode, state = rec.Title, rec.Mode, rec.State
		createdAt, updatedAt = rec.CreatedAt, rec.UpdatedAt
	}
	if hasTS {
		if ts.Title != "" {
			title = ts.Title
		}
		if ts.Mode != "" {
			mode = ts.Mode
		}
		if ts.CreatedAt != "" && createdAt == "" {
			createdAt = ts.CreatedAt
		}
	}
	if isLive {
		snap := live.Snapshot()
		if snap.Title != "" {
			title = snap.Title
		}
		mode = string(snap.Mode)
		state = string(snap.State)
		if createdAt == "" {
			createdAt = snap.CreatedAt
		}
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if format == "json" {
		messages := []history.Record{}
		if hasHist && rec.Records != nil {
			messages = rec.Records
		}
		summary := ""
		if hasTS {
			summary = ts.Summary
		}
		payload := map[string]any{
			"sessionId":  id,
			"title":      policy.RedactString(title),
			"mode":       mode,
			"state":      state,
			"createdAt":  createdAt,
			"updatedAt":  updatedAt,
			"exportedAt": now,
			"summary":    policy.RedactString(summary),
			"messages":   messages,
		}
		if hasTS {
			payload["usage"] = ts.Usage
			payload["transcript"] = ts
		}
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.json"`, safeExportName(id)))
		writeJSON(w, http.StatusOK, payload)
		return
	}
	var b strings.Builder
	heading := title
	if heading == "" {
		heading = id
	}
	b.WriteString("# " + policy.RedactString(heading) + "\n\n")
	b.WriteString("- Session: " + id + "\n")
	if mode != "" {
		b.WriteString("- Mode: " + mode + "\n")
	}
	if state != "" {
		b.WriteString("- State: " + state + "\n")
	}
	b.WriteString("- Exported: " + now + "\n\n")
	if hasTS && strings.TrimSpace(ts.Summary) != "" {
		b.WriteString("## Summary\n\n" + policy.RedactString(ts.Summary) + "\n\n")
	}
	b.WriteString("## Messages\n\n")
	wrote := false
	if hasHist {
		for _, m := range rec.Records {
			switch m.Kind {
			case "message":
				b.WriteString("### " + m.Role + "\n\n" + policy.RedactString(m.Content) + "\n\n")
				wrote = true
			case "tool":
				status := "error"
				if m.OK != nil && *m.OK {
					status = "ok"
				}
				line := fmt.Sprintf("- tool `%s` risk=%s result=%s duration=%dms", m.ToolName, m.Risk, status, m.DurationMs)
				if m.Preview != "" {
					line += " preview=" + policy.RedactString(m.Preview)
				}
				b.WriteString(line + "\n")
				wrote = true
			case "summary":
				b.WriteString("> 历史摘要（" + m.Strategy + "）\n\n" + policy.RedactString(m.Content) + "\n\n")
				wrote = true
			}
		}
	}
	if !wrote && hasTS {
		for _, m := range ts.Messages {
			content := policy.RedactString(m.Content)
			if strings.TrimSpace(content) == "" && len(m.ToolCalls) == 0 {
				continue
			}
			b.WriteString("### " + m.Role + "\n\n" + content + "\n\n")
			wrote = true
		}
	}
	if !wrote {
		b.WriteString("_暂无消息记录_\n")
	}
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.md"`, safeExportName(id)))
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, b.String())
}

func (s *Server) handleSessionContext(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	clientID := resolveClientID(r, "")
	if live, ok := s.sessions.Get(id); ok {
		if err := live.ValidateLease(clientID); err != nil {
			switch {
			case errors.Is(err, session.ErrClientIDRequired):
				writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
			default:
				writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
			}
			return
		}
		payload := s.engine.ContextUsage(live)
		payload["autoCompactThresholdPct"] = s.store.Config().AutoCompactThresholdPct
		writeJSON(w, http.StatusOK, payload)
		return
	}
	ts, hasTS := s.engine.Transcript().Get(id)
	_, hasHist := s.history.Get(id)
	if !hasTS && !hasHist {
		writeError(w, http.StatusNotFound, policy.CodeSessionNotFound, "session not found")
		return
	}
	cfg := s.store.Config()
	budget := compact.NewBudget(cfg.ContextWindow, cfg.MaxOutputTokens, cfg.AutoCompactThresholdPct, cfg.CompactKeepRecentTurns, cfg.CompactStrategy)
	promptTokens, completionTokens := 0, 0
	summaryID, compactedAt := "", ""
	est := 0
	if hasTS {
		if ts.Usage != nil {
			promptTokens = ts.Usage.LastPromptTokens
			completionTokens = ts.Usage.LastCompletionTokens
		}
		summaryID = ts.SummaryID
		compactedAt = ts.CompactedAt
		est = compact.EstimateMessages(ts.Messages)
		if est < promptTokens {
			est = promptTokens
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sessionId":               id,
		"state":                   "PERSISTED",
		"estimatedTokens":         est,
		"promptTokens":            promptTokens,
		"completionTokens":        completionTokens,
		"contextWindow":           budget.ContextWindow,
		"thresholdTokens":         budget.ThresholdTokens(),
		"usagePct":                budget.Pct(est),
		"autoCompactEnabled":      cfg.AutoCompactEnabled,
		"compactStrategy":         budget.Strategy,
		"keepRecentTurns":         budget.KeepRecentTurns,
		"lastCompactedAt":         compactedAt,
		"summaryId":               summaryID,
		"autoCompactThresholdPct": cfg.AutoCompactThresholdPct,
	})
}

func (s *Server) handleMCPDiscover(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SessionID string `json:"sessionId"`
		ClientID  string `json:"clientId"`
		Tools     []struct {
			Name        string `json:"name"`
			Title       string `json:"title"`
			Description string `json:"description"`
		} `json:"tools"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return
	}
	sessionID := strings.TrimSpace(body.SessionID)
	if sessionID != "" {
		if sess, ok := s.sessions.Get(sessionID); ok {
			clientID := resolveClientID(r, body.ClientID)
			if err := sess.ValidateLease(clientID); err != nil {
				switch {
				case errors.Is(err, session.ErrClientIDRequired):
					writeError(w, http.StatusBadRequest, policy.CodeClientIDRequired, "clientId is required")
				default:
					writeError(w, http.StatusConflict, policy.CodeSessionLocked, err.Error())
				}
				return
			}
		}
	}
	in := make([]policy.DynamicTool, 0, len(body.Tools))
	for _, t := range body.Tools {
		in = append(in, policy.DynamicTool{Name: t.Name, Title: t.Title, Description: t.Description})
	}
	accepted, skipped := s.engine.RegisterDynamicMCP(sessionID, in)
	view := make([]map[string]any, 0, len(accepted))
	for _, t := range accepted {
		view = append(view, map[string]any{
			"name": t.Name, "wireName": policy.DynamicWireName(t.Name),
			"title": t.Title, "description": t.Description, "risk": t.Risk,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sessionId": sessionID,
		"accepted":  len(accepted),
		"skipped":   skipped,
		"tools":     view,
	})
}

func modelsSource(baseURL string) string {
	u, err := netguard.ValidateBaseURL(baseURL, true)
	if err == nil && netguard.IsLoopbackHost(u.Hostname()) {
		return "gateway"
	}
	return "upstream"
}

func (s *Server) handleModels(w http.ResponseWriter, r *http.Request) {
	cfg := s.store.Config()
	if !s.store.HasAPIKey() {
		writeError(w, http.StatusBadRequest, policy.CodeMissingModelKey, "model API key is not configured")
		return
	}
	apiKey, err := s.store.APIKey()
	if err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeMissingModelKey, "model API key is not configured")
		return
	}
	base, err := netguard.ValidateBaseURL(cfg.BaseURL, cfg.AllowLoopbackUpstream)
	if err != nil {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidConfig, "baseUrl: "+policy.RedactString(err.Error()))
		return
	}
	refresh := false
	switch strings.ToLower(strings.TrimSpace(r.URL.Query().Get("refresh"))) {
	case "1", "true", "yes":
		refresh = true
	}
	fp := sha256.Sum256([]byte(apiKey))
	cacheKey := base.String() + "|" + fmt.Sprintf("%x", fp[:8]) + "|" + strconv.FormatBool(cfg.AllowLoopbackUpstream)
	if !refresh {
		s.modelsMu.Lock()
		if s.modelsCache.key == cacheKey && s.modelsCache.models != nil && time.Since(s.modelsCache.fetchedAt) < 5*time.Minute {
			models := append([]modelEntry(nil), s.modelsCache.models...)
			fetched := s.modelsCache.fetchedAt
			s.modelsMu.Unlock()
			writeJSON(w, http.StatusOK, map[string]any{
				"models": models, "source": modelsSource(cfg.BaseURL),
				"fetchedAt": fetched.Format(time.RFC3339), "cached": true,
			})
			return
		}
		s.modelsMu.Unlock()
	}
	models, err := fetchUpstreamModels(r.Context(), strings.TrimRight(base.String(), "/"), apiKey, cfg.AllowLoopbackUpstream)
	if err != nil {
		writeError(w, http.StatusBadGateway, "MODELS_UNAVAILABLE", policy.RedactString(strings.ReplaceAll(err.Error(), apiKey, "[REDACTED]")))
		return
	}
	now := time.Now().UTC()
	s.modelsMu.Lock()
	s.modelsCache = modelsCacheEntry{key: cacheKey, models: models, fetchedAt: now}
	s.modelsMu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"models": models, "source": modelsSource(cfg.BaseURL),
		"fetchedAt": now.Format(time.RFC3339), "cached": false,
	})
}

func fetchUpstreamModels(ctx context.Context, baseURL, apiKey string, allowLoopback bool) ([]modelEntry, error) {
	client := netguard.NewSafeHTTPClient(allowLoopback, 8*time.Second)
	reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, baseURL+"/models", nil)
	if err != nil {
		return nil, errors.New("invalid upstream models request")
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("upstream models request failed: %v", policy.RedactString(err.Error()))
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("upstream /models returned status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, (1<<20)+1))
	if err != nil {
		return nil, errors.New("failed to read upstream model list")
	}
	if len(data) > 1<<20 {
		return nil, errors.New("upstream model list exceeds 1MB")
	}
	return parseModelList(data)
}

func toIntValue(v any) (int, bool) {
	switch x := v.(type) {
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return int(n), true
		}
		if f, err := x.Float64(); err == nil {
			return int(f), true
		}
	case float64:
		return int(x), true
	case int:
		return x, true
	case int64:
		return int(x), true
	}
	return 0, false
}

func parseModelList(data []byte) ([]modelEntry, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var root any
	if err := dec.Decode(&root); err != nil {
		return nil, errors.New("invalid upstream model list")
	}
	var rawList []any
	switch x := root.(type) {
	case []any:
		rawList = x
	case map[string]any:
		if arr, ok := x["data"].([]any); ok {
			rawList = arr
		} else if arr, ok := x["models"].([]any); ok {
			rawList = arr
		} else {
			return nil, errors.New("unrecognized upstream model list format")
		}
	default:
		return nil, errors.New("unrecognized upstream model list format")
	}
	seen := make(map[string]bool, len(rawList))
	out := make([]modelEntry, 0, len(rawList))
	for _, item := range rawList {
		id := ""
		cw := 0
		switch v := item.(type) {
		case string:
			id = v
		case map[string]any:
			if s, ok := v["id"].(string); ok {
				id = s
			}
			if id == "" {
				if s, ok := v["name"].(string); ok {
					id = s
				}
			}
			for _, k := range []string{"contextWindow", "context_window", "context_length", "max_context_length", "max_input_tokens", "max_model_len"} {
				if n, ok := toIntValue(v[k]); ok && n > 0 {
					cw = n
					break
				}
			}
		}
		id = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(id), "models/"))
		if id == "" || len(id) > 200 || seen[id] {
			continue
		}
		clean := true
		for _, r := range id {
			if r < 0x20 || r == 0x7f {
				clean = false
				break
			}
		}
		if !clean {
			continue
		}
		seen[id] = true
		out = append(out, modelEntry{ID: id, ContextWindow: cw})
		if len(out) >= 500 {
			break
		}
	}
	return out, nil
}

func (s *Server) handleUI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/")
	if name == "" {
		name = "index.html"
	}
	if name != "index.html" {
		writeError(w, http.StatusNotFound, "NOT_FOUND", "not found")
		return
	}
	data, err := fs.ReadFile(s.ui, "ui/index.html")
	if err != nil {
		writeError(w, http.StatusNotFound, "NOT_FOUND", "ui not available")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = fmt.Fprint(w, string(data))
	}
}
