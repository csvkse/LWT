// Package integration implements the plugin-to-plugin integration control plane
// used by agents-hub (status, model apply/restore, MCP sync/refresh/clear).
package integration

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"

	"linuxwebtool.local/ui-assistant/internal/audit"
	"linuxwebtool.local/ui-assistant/internal/mcpconfig"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/store"
)

const (
	// CallerPluginAgentsHub is the only trusted interop caller.
	CallerPluginAgentsHub = "agents-hub"
	// ActorAgentsHub is the audit actor label for interop operations.
	ActorAgentsHub = "plugin:agents-hub"

	CodeInteropUnauthorized = "INTEROP_UNAUTHORIZED"
	CodeUnsupportedProvider = "UNSUPPORTED_PROVIDER"
	CodeBackupFailed        = "BACKUP_FAILED"
	CodeStoreFailed         = "STORE_FAILED"
	CodeInvalidMCP          = "INVALID_MCP_SNAPSHOT"

	StatusReady                = "ready"
	StatusError                = "error"
	StatusUnsupportedTransport = "unsupported_transport"

	maxBodyBytes = 256 << 10
)

// RuntimeStatus is the runtime MCP connection state for one server.
type RuntimeStatus struct {
	Status    string
	ToolCount int
	ErrorCode string
}

// Hook lets the MCP client layer connect/disconnect servers after persistence.
// Implementations must not log or echo secret values.
type Hook interface {
	Apply(ctx context.Context, servers []mcpconfig.Spec) map[string]RuntimeStatus
	Refresh(ctx context.Context, servers []mcpconfig.Spec) map[string]RuntimeStatus
	Clear(ctx context.Context) error
	Status() map[string]RuntimeStatus
}

// Options configures the integration handler.
type Options struct {
	Store   *store.Store
	Audit   *audit.Logger
	Version string
	Hook    Hook
}

// Handler serves the /api/internal/integration/* endpoints.
type Handler struct {
	store   *store.Store
	audit   *audit.Logger
	version string
	hook    Hook
	mcp     *mcpconfig.Store
	mcpMu   sync.Mutex
}

// New builds the integration handler.
func New(opts Options) *Handler {
	return &Handler{
		store:   opts.Store,
		audit:   opts.Audit,
		version: opts.Version,
		hook:    opts.Hook,
		mcp:     mcpconfig.New(opts.Store),
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{"code": code, "message": policy.RedactString(message)},
	})
}

func decodeRequest(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return true
		}
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return false
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "invalid JSON body")
		return false
	}
	return true
}

func errorDetail(err, sentinel error) string {
	msg := err.Error()
	prefix := sentinel.Error() + ": "
	if strings.HasPrefix(msg, prefix) {
		msg = strings.TrimPrefix(msg, prefix)
	}
	return policy.RedactString(msg)
}

func (h *Handler) recordAudit(action, result, errorCode string, detail map[string]any) {
	if h.audit == nil {
		return
	}
	summary := ""
	if len(detail) > 0 {
		if raw, err := json.Marshal(detail); err == nil {
			summary = string(raw)
		}
	}
	_ = h.audit.Append(audit.Entry{
		Actor:       ActorAgentsHub,
		Tool:        action,
		Result:      result,
		ErrorCode:   errorCode,
		ArgsSummary: summary,
	})
}

// ModelStatus is the non-secret model view returned by status/apply/restore.
type ModelStatus struct {
	ManagedBy     string `json:"managedBy"`
	Provider      string `json:"provider"`
	BaseURL       string `json:"baseUrl"`
	Model         string `json:"model"`
	ContextWindow int    `json:"contextWindow"`
	HasKey        bool   `json:"hasKey"`
	Revision      string `json:"revision"`
	Applied       bool   `json:"applied,omitempty"`
}

// ServerStatus is the non-secret runtime state of one MCP server.
type ServerStatus struct {
	ID        string `json:"id"`
	Transport string `json:"transport"`
	Status    string `json:"status"`
	ToolCount int    `json:"toolCount"`
	ErrorCode string `json:"errorCode"`
}

// MCPStatus is the MCP section of the status response.
type MCPStatus struct {
	ManagedBy   string         `json:"managedBy"`
	Revision    string         `json:"revision"`
	ServerCount int            `json:"serverCount"`
	ToolCount   int            `json:"toolCount"`
	Servers     []ServerStatus `json:"servers"`
}

func (h *Handler) currentModelStatus() ModelStatus {
	cfg := h.store.Config()
	return ModelStatus{
		ManagedBy:     cfg.ManagedBy,
		Provider:      cfg.Provider,
		BaseURL:       cfg.BaseURL,
		Model:         cfg.Model,
		ContextWindow: cfg.ContextWindow,
		HasKey:        h.store.HasAPIKey(),
		Revision:      h.store.ModelRevision(),
	}
}

func sanitizeStatusField(s string) string {
	s = strings.TrimSpace(policy.RedactString(s))
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

func (h *Handler) buildServerStatuses(servers []mcpconfig.Server, runtime map[string]RuntimeStatus) []ServerStatus {
	out := make([]ServerStatus, 0, len(servers))
	for _, srv := range servers {
		st := ServerStatus{ID: srv.ID, Transport: srv.Transport}
		if srv.Transport == "sse" {
			st.Status = StatusUnsupportedTransport
			st.ErrorCode = "UNSUPPORTED_TRANSPORT"
			out = append(out, st)
			continue
		}
		rt, ok := runtime[srv.ID]
		if !ok {
			rt = RuntimeStatus{Status: StatusError, ErrorCode: "MCP_CLIENT_UNAVAILABLE"}
		}
		if h.hook == nil {
			rt = RuntimeStatus{Status: StatusError, ErrorCode: "MCP_CLIENT_UNAVAILABLE"}
		}
		st.Status = sanitizeStatusField(rt.Status)
		if st.Status == "" {
			st.Status = StatusError
		}
		st.ErrorCode = sanitizeStatusField(rt.ErrorCode)
		if rt.ToolCount > 0 {
			st.ToolCount = rt.ToolCount
		}
		out = append(out, st)
	}
	return out
}

func (h *Handler) currentMCPStatus() (mcpconfig.Registry, []ServerStatus, error) {
	h.mcpMu.Lock()
	reg, _, err := h.mcp.Load()
	h.mcpMu.Unlock()
	if err != nil {
		return mcpconfig.Registry{}, nil, err
	}
	var runtime map[string]RuntimeStatus
	if h.hook != nil {
		runtime = h.hook.Status()
	}
	return reg, h.buildServerStatuses(reg.Servers, runtime), nil
}

func totalToolCount(statuses []ServerStatus) int {
	total := 0
	for _, st := range statuses {
		if st.ToolCount > 0 {
			total += st.ToolCount
		}
	}
	return total
}

// HandleStatus implements POST /api/internal/integration/status.
func (h *Handler) HandleStatus(w http.ResponseWriter, r *http.Request) {
	var body struct{}
	if !decodeRequest(w, r, &body) {
		return
	}
	model := h.currentModelStatus()
	reg, statuses, err := h.currentMCPStatus()
	if err != nil {
		writeError(w, http.StatusInternalServerError, CodeStoreFailed, "failed to load MCP configuration")
		return
	}
	managedBy := ""
	if reg.Source != "" {
		managedBy = reg.Source
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"plugin":  "ui-assistant",
		"version": h.version,
		"model":   model,
		"mcp": MCPStatus{
			ManagedBy:   managedBy,
			Revision:    reg.Revision,
			ServerCount: len(reg.Servers),
			ToolCount:   totalToolCount(statuses),
			Servers:     statuses,
		},
	})
}

type modelApplyRequest struct {
	Source        string `json:"source"`
	ProfileID     string `json:"profileId"`
	Provider      string `json:"provider"`
	BaseURL       string `json:"baseUrl"`
	Model         string `json:"model"`
	ContextWindow int    `json:"contextWindow"`
	APIKey        string `json:"apiKey"`
	ClearKey      bool   `json:"clearKey"`
}

// HandleModelApply implements POST /api/internal/integration/model/apply.
func (h *Handler) HandleModelApply(w http.ResponseWriter, r *http.Request) {
	var body modelApplyRequest
	if !decodeRequest(w, r, &body) {
		return
	}
	if strings.TrimSpace(body.Source) != CallerPluginAgentsHub {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "source must be agents-hub")
		return
	}
	keySet := body.APIKey != ""
	detail := map[string]any{
		"profileId":     strings.TrimSpace(body.ProfileID),
		"model":         strings.TrimSpace(body.Model),
		"baseUrl":       strings.TrimSpace(body.BaseURL),
		"contextWindow": body.ContextWindow,
		"keySet":        keySet,
		"clearKey":      body.ClearKey,
	}
	view, err := h.store.ApplyModel(store.ModelApplyInput{
		Provider:      body.Provider,
		BaseURL:       body.BaseURL,
		Model:         body.Model,
		ContextWindow: body.ContextWindow,
		APIKey:        body.APIKey,
		ClearKey:      body.ClearKey,
		ManagedBy:     store.ManagedByAgentsHub,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnsupportedProvider):
			detail["revision"] = ""
			h.recordAudit("interop.model_apply", "error", CodeUnsupportedProvider, detail)
			writeError(w, http.StatusBadRequest, CodeUnsupportedProvider, err.Error())
		case errors.Is(err, store.ErrInvalidConfig):
			detail["revision"] = ""
			h.recordAudit("interop.model_apply", "error", policy.CodeInvalidConfig, detail)
			writeError(w, http.StatusBadRequest, policy.CodeInvalidConfig, errorDetail(err, store.ErrInvalidConfig))
		case errors.Is(err, store.ErrBackupFailed):
			detail["revision"] = ""
			h.recordAudit("interop.model_apply", "error", CodeBackupFailed, detail)
			writeError(w, http.StatusConflict, CodeBackupFailed, "failed to snapshot model configuration")
		default:
			detail["revision"] = ""
			h.recordAudit("interop.model_apply", "error", CodeStoreFailed, detail)
			writeError(w, http.StatusInternalServerError, CodeStoreFailed, "failed to persist model configuration")
		}
		return
	}
	status := ModelStatus{
		ManagedBy:     view.ManagedBy,
		Provider:      view.Provider,
		BaseURL:       view.BaseURL,
		Model:         view.Model,
		ContextWindow: view.ContextWindow,
		HasKey:        view.HasKey,
		Revision:      h.store.ModelRevision(),
		Applied:       true,
	}
	detail["revision"] = status.Revision
	h.recordAudit("interop.model_apply", "ok", "", detail)
	writeJSON(w, http.StatusOK, status)
}

// HandleModelRestore implements POST /api/internal/integration/model/restore.
func (h *Handler) HandleModelRestore(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Source string `json:"source"`
	}
	if !decodeRequest(w, r, &body) {
		return
	}
	if strings.TrimSpace(body.Source) != CallerPluginAgentsHub {
		writeError(w, http.StatusBadRequest, policy.CodeInvalidRequest, "source must be agents-hub")
		return
	}
	restored, _, err := h.store.RestoreModel(store.ManagedByAgentsHub)
	if err != nil {
		h.recordAudit("interop.model_restore", "error", CodeStoreFailed, map[string]any{"restored": false})
		writeError(w, http.StatusInternalServerError, CodeStoreFailed, "failed to restore model configuration")
		return
	}
	if !restored {
		h.recordAudit("interop.model_restore", "ok", "", map[string]any{"restored": false})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "restored": false})
		return
	}
	status := h.currentModelStatus()
	h.recordAudit("interop.model_restore", "ok", "", map[string]any{"restored": true, "revision": status.Revision})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"restored": true,
		"model":    status,
	})
}

type mcpSyncRequest struct {
	Source   string                  `json:"source"`
	Revision string                  `json:"revision"`
	Servers  []mcpconfig.ServerInput `json:"servers"`
}

// HandleMCPSync implements POST /api/internal/integration/mcp/sync.
func (h *Handler) HandleMCPSync(w http.ResponseWriter, r *http.Request) {
	var body mcpSyncRequest
	if !decodeRequest(w, r, &body) {
		return
	}
	if strings.TrimSpace(body.Source) != CallerPluginAgentsHub {
		writeError(w, http.StatusBadRequest, CodeInvalidMCP, "source must be agents-hub")
		return
	}
	snap := mcpconfig.Snapshot{Source: body.Source, Revision: body.Revision, Servers: body.Servers}

	h.mcpMu.Lock()
	res, err := h.mcp.Sync(snap)
	if err != nil {
		h.mcpMu.Unlock()
		var verr *mcpconfig.ValidationError
		if errors.As(err, &verr) {
			h.recordAudit("interop.mcp_sync", "error", CodeInvalidMCP, map[string]any{"revision": body.Revision})
			writeError(w, http.StatusBadRequest, CodeInvalidMCP, verr.Message)
			return
		}
		h.recordAudit("interop.mcp_sync", "error", CodeStoreFailed, map[string]any{"revision": body.Revision})
		writeError(w, http.StatusInternalServerError, CodeStoreFailed, "failed to persist MCP configuration")
		return
	}

	var servers []mcpconfig.Server
	var reg mcpconfig.Registry
	if loaded, _, lerr := h.mcp.Load(); lerr == nil {
		reg = loaded
	}
	if res.Changed {
		servers = make([]mcpconfig.Server, 0, len(res.Specs))
		for _, sp := range res.Specs {
			servers = append(servers, sp.Server)
		}
	} else {
		servers = reg.Servers
	}
	var runtime map[string]RuntimeStatus
	if res.Changed && h.hook != nil {
		runtime = h.hook.Apply(r.Context(), res.Specs)
	} else if h.hook != nil {
		runtime = h.hook.Status()
	}
	h.mcpMu.Unlock()

	statuses := h.buildServerStatuses(servers, runtime)
	rev := reg.Revision
	if rev == "" {
		rev = strings.TrimSpace(body.Revision)
	}
	ids := make([]string, 0, len(servers))
	for _, srv := range servers {
		ids = append(ids, srv.ID)
	}
	h.recordAudit("interop.mcp_sync", "ok", "", map[string]any{
		"revision":    rev,
		"serverCount": len(servers),
		"unchanged":   !res.Changed,
		"saved":       res.Saved,
		"removed":     res.Removed,
		"servers":     ids,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"revision":  rev,
		"unchanged": !res.Changed,
		"saved":     res.Saved,
		"removed":   res.Removed,
		"servers":   statuses,
		"toolCount": totalToolCount(statuses),
	})
}

// HandleMCPRefresh implements POST /api/internal/integration/mcp/refresh.
func (h *Handler) HandleMCPRefresh(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Source string `json:"source"`
	}
	if !decodeRequest(w, r, &body) {
		return
	}
	if strings.TrimSpace(body.Source) != CallerPluginAgentsHub {
		writeError(w, http.StatusBadRequest, CodeInvalidMCP, "source must be agents-hub")
		return
	}
	h.mcpMu.Lock()
	reg, _, err := h.mcp.Load()
	if err != nil {
		h.mcpMu.Unlock()
		h.recordAudit("interop.mcp_refresh", "error", CodeStoreFailed, nil)
		writeError(w, http.StatusInternalServerError, CodeStoreFailed, "failed to load MCP configuration")
		return
	}
	specs, serr := h.mcp.Specs()
	if serr != nil {
		h.mcpMu.Unlock()
		h.recordAudit("interop.mcp_refresh", "error", CodeStoreFailed, nil)
		writeError(w, http.StatusInternalServerError, CodeStoreFailed, "failed to load MCP configuration")
		return
	}
	var runtime map[string]RuntimeStatus
	if h.hook != nil {
		runtime = h.hook.Refresh(r.Context(), specs)
	}
	h.mcpMu.Unlock()

	statuses := h.buildServerStatuses(reg.Servers, runtime)
	ids := make([]string, 0, len(reg.Servers))
	for _, srv := range reg.Servers {
		ids = append(ids, srv.ID)
	}
	h.recordAudit("interop.mcp_refresh", "ok", "", map[string]any{
		"revision":    reg.Revision,
		"serverCount": len(reg.Servers),
		"servers":     ids,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"revision":  reg.Revision,
		"unchanged": false,
		"saved":     0,
		"removed":   0,
		"servers":   statuses,
		"toolCount": totalToolCount(statuses),
	})
}

// HandleMCPClear implements POST /api/internal/integration/mcp/clear.
func (h *Handler) HandleMCPClear(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Source string `json:"source"`
	}
	if !decodeRequest(w, r, &body) {
		return
	}
	if strings.TrimSpace(body.Source) != CallerPluginAgentsHub {
		writeError(w, http.StatusBadRequest, CodeInvalidMCP, "source must be agents-hub")
		return
	}
	h.mcpMu.Lock()
	if h.hook != nil {
		_ = h.hook.Clear(r.Context())
	}
	removed, err := h.mcp.Clear()
	h.mcpMu.Unlock()
	if err != nil {
		h.recordAudit("interop.mcp_clear", "error", CodeStoreFailed, nil)
		writeError(w, http.StatusInternalServerError, CodeStoreFailed, "failed to clear MCP configuration")
		return
	}
	h.recordAudit("interop.mcp_clear", "ok", "", map[string]any{"removed": removed})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": removed})
}
