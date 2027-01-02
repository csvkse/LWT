package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"lwt/shared/lwtkit"
	"lwt/shared/lwtkit/obsidianbind"

	"lwt/plugins/signal-watch/internal/obsidian"
	"lwt/plugins/signal-watch/internal/service"
)

const obsidianVaultPluginID = "obsidian-vault"

// ObsidianBindingHandler exposes the unified /api/v1/obsidian-binding/* endpoints for signal-watch.
type ObsidianBindingHandler struct {
	adapter      *obsidian.SignalWatchObsidianAdapter
	invokeClient *lwtkit.PluginInvokeClient

	mu    sync.RWMutex
	cache map[string]obsidianbind.BindingRecord
}

// NewObsidianBindingHandler creates a handler backed by SignalService and PluginInvokeClient.
func NewObsidianBindingHandler(svc *service.SignalService, invokeClient *lwtkit.PluginInvokeClient) *ObsidianBindingHandler {
	if invokeClient == nil {
		invokeClient = lwtkit.NewPluginInvokeClientFromEnv(obsidian.PluginID)
	}
	return &ObsidianBindingHandler{
		adapter:      obsidian.NewSignalWatchObsidianAdapter(svc.Archive()),
		invokeClient: invokeClient,
		cache:        make(map[string]obsidianbind.BindingRecord),
	}
}

// Register mounts all obsidian-binding routes onto mux.
func (h *ObsidianBindingHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/obsidian-binding/spec", h.handleSpec)
	mux.HandleFunc("GET /api/v1/obsidian-binding/manifest", h.handleSpec)
	mux.HandleFunc("GET /api/v1/obsidian-binding/status", h.handleStatus)
	mux.HandleFunc("POST /api/v1/obsidian-binding/bind", h.handleBind)
	mux.HandleFunc("POST /api/v1/obsidian-binding/sync", h.handleSync)
	mux.HandleFunc("DELETE /api/v1/obsidian-binding/{id}", h.handleUnbind)
	mux.HandleFunc("POST /api/v1/obsidian-binding/pull-diff", h.handlePullDiff)
	mux.HandleFunc("POST /api/v1/obsidian-binding/apply-back", h.handleApplyBack)
}

func (h *ObsidianBindingHandler) handleSpec(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, h.adapter.ExportSpec())
}

func (h *ObsidianBindingHandler) handleStatus(w http.ResponseWriter, r *http.Request) {
	if h.invokeClient != nil && h.invokeClient.Enabled() {
		path := "/api/v1/bindings?sourcePlugin=" + url.QueryEscape(obsidian.PluginID)
		resp, err := h.invokeClient.Invoke(r.Context(), obsidianVaultPluginID, path, nil, &lwtkit.InvokeOptions{
			Method: http.MethodGet,
		})
		if err == nil {
			bindings := decodeBindingList(resp.Body())
			h.replaceCache(bindings)
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":       true,
				"pluginId": obsidian.PluginID,
				"source":   obsidianVaultPluginID,
				"bindings": bindings,
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"pluginId": obsidian.PluginID,
			"source":   "cache",
			"bindings": h.listCache(),
			"warning":  err.Error(),
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"pluginId": obsidian.PluginID,
		"source":   "cache",
		"bindings": h.listCache(),
	})
}

func (h *ObsidianBindingHandler) handleBind(w http.ResponseWriter, r *http.Request) {
	var req obsidianbind.BindRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}

	req.SourcePluginID = obsidian.PluginID
	if strings.TrimSpace(req.SlotID) == "" {
		req.SlotID = obsidian.DefaultSlotID
	}
	if strings.TrimSpace(req.AdapterType) == "" {
		req.AdapterType = h.adapter.Type()
	}
	if strings.TrimSpace(req.TargetSubdir) == "" {
		req.TargetSubdir = obsidian.DefaultSubdir
	}
	if req.Strategy == "" {
		req.Strategy = obsidianbind.StrategyMirrorOneWay
	}
	if req.ConflictPolicy == "" {
		req.ConflictPolicy = h.adapter.Capabilities().DefaultConflictPolicy
	}

	if err := req.Validate(); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}

	spec := obsidianbind.BindingSpec{
		SourcePluginID: req.SourcePluginID,
		SlotID:         req.SlotID,
		AdapterType:    req.AdapterType,
		VaultID:        req.VaultID,
		TargetSubdir:   req.TargetSubdir,
		Strategy:       req.Strategy,
		ConflictPolicy: req.ConflictPolicy,
		WithFolderNote: req.WithFolderNote,
		IncludeGlobs:   req.IncludeGlobs,
		ExcludeGlobs:   req.ExcludeGlobs,
		Options:        req.Options,
	}
	if err := h.adapter.ValidateSource(r.Context(), spec); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := h.adapter.PrepareExport(r.Context(), spec); err != nil {
		writeErr(w, http.StatusInternalServerError, "prepare export failed: "+err.Error())
		return
	}

	if h.invokeClient == nil || !h.invokeClient.Enabled() {
		writeErr(w, http.StatusServiceUnavailable, "obsidian-vault invoke client is not configured")
		return
	}

	var out obsidianbind.BindResponse
	_, err := h.invokeClient.InvokeJSON(r.Context(), obsidianVaultPluginID, "/api/v1/bindings", req, &out, &lwtkit.InvokeOptions{
		Method:         http.MethodPost,
		IdempotencyKey: req.IdempotencyKey,
	})
	if err != nil {
		writeInvokeErr(w, err)
		return
	}
	if out.Binding.ID != "" {
		h.putCache(out.Binding)
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *ObsidianBindingHandler) handleSync(w http.ResponseWriter, r *http.Request) {
	var body struct {
		obsidianbind.SyncRequest
		SlotID string `json:"slotId,omitempty"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	bindingID := strings.TrimSpace(body.BindingID)
	if bindingID == "" {
		writeErr(w, http.StatusBadRequest, "bindingId is required")
		return
	}

	slotID := strings.TrimSpace(body.SlotID)
	if slotID == "" {
		if rec, ok := h.getCache(bindingID); ok && rec.SlotID != "" {
			slotID = rec.SlotID
		} else {
			slotID = obsidian.DefaultSlotID
		}
	}
	spec := obsidianbind.BindingSpec{
		BindingID:      bindingID,
		SourcePluginID: obsidian.PluginID,
		SlotID:         slotID,
		AdapterType:    h.adapter.Type(),
		Strategy:       obsidianbind.StrategyMirrorOneWay,
	}
	if _, err := h.adapter.PrepareExport(r.Context(), spec); err != nil {
		writeErr(w, http.StatusInternalServerError, "prepare export failed: "+err.Error())
		return
	}

	if h.invokeClient == nil || !h.invokeClient.Enabled() {
		writeErr(w, http.StatusServiceUnavailable, "obsidian-vault invoke client is not configured")
		return
	}

	syncPath := fmt.Sprintf("/api/v1/bindings/%s/sync", url.PathEscape(bindingID))
	var out obsidianbind.SyncResult
	_, err := h.invokeClient.InvokeJSON(r.Context(), obsidianVaultPluginID, syncPath, body.SyncRequest, &out, &lwtkit.InvokeOptions{
		Method: http.MethodPost,
	})
	if err != nil {
		writeInvokeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *ObsidianBindingHandler) handleUnbind(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "binding id is required")
		return
	}
	if h.invokeClient == nil || !h.invokeClient.Enabled() {
		writeErr(w, http.StatusServiceUnavailable, "obsidian-vault invoke client is not configured")
		return
	}

	delPath := fmt.Sprintf("/api/v1/bindings/%s", url.PathEscape(id))
	if mode := strings.TrimSpace(r.URL.Query().Get("cleanupMode")); mode != "" {
		delPath += "?cleanupMode=" + url.QueryEscape(mode)
	}
	if _, err := h.invokeClient.Invoke(r.Context(), obsidianVaultPluginID, delPath, nil, &lwtkit.InvokeOptions{
		Method: http.MethodDelete,
	}); err != nil {
		writeInvokeErr(w, err)
		return
	}
	h.deleteCache(id)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"bindingId": id,
		"deleted":   true,
	})
}

func (h *ObsidianBindingHandler) handlePullDiff(w http.ResponseWriter, r *http.Request) {
	var req obsidianbind.PullDiffRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	if strings.TrimSpace(req.SlotID) == "" {
		req.SlotID = obsidian.DefaultSlotID
	}
	spec := obsidianbind.BindingSpec{
		SourcePluginID: obsidian.PluginID,
		SlotID:         req.SlotID,
		AdapterType:    h.adapter.Type(),
		Strategy:       obsidianbind.StrategyMirrorOneWay,
	}
	entries, nextCursor, err := h.adapter.Scan(r.Context(), spec, req.SinceCursor)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	hasMore := false
	if req.Limit > 0 && len(entries) > req.Limit {
		entries = entries[:req.Limit]
		hasMore = true
	}
	for i := range entries {
		rendered, rerr := h.adapter.RenderMarkdown(r.Context(), spec, entries[i])
		if rerr != nil {
			writeErr(w, http.StatusInternalServerError, rerr.Error())
			return
		}
		entries[i].Content = string(rendered)
	}
	writeJSON(w, http.StatusOK, obsidianbind.PullDiffResponse{
		Entries:    entries,
		NextCursor: nextCursor,
		HasMore:    hasMore,
	})
}

func (h *ObsidianBindingHandler) handleApplyBack(w http.ResponseWriter, r *http.Request) {
	var req obsidianbind.ApplyBackRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	err := h.adapter.ApplyBack(r.Context(), obsidianbind.BindingSpec{SlotID: req.SlotID}, req.LogicalPath, []byte(req.Content), req.ExpectedBaseHash)
	if errors.Is(err, obsidian.ErrReadOnly) {
		writeJSON(w, http.StatusMethodNotAllowed, obsidianbind.ApplyBackResponse{
			OK:      false,
			Message: err.Error(),
		})
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, obsidianbind.ApplyBackResponse{OK: true})
}

func (h *ObsidianBindingHandler) putCache(rec obsidianbind.BindingRecord) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.cache[rec.ID] = rec
}

func (h *ObsidianBindingHandler) getCache(id string) (obsidianbind.BindingRecord, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	rec, ok := h.cache[id]
	return rec, ok
}

func (h *ObsidianBindingHandler) deleteCache(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.cache, id)
}

func (h *ObsidianBindingHandler) replaceCache(list []obsidianbind.BindingRecord) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.cache = make(map[string]obsidianbind.BindingRecord, len(list))
	for _, rec := range list {
		if rec.ID != "" {
			h.cache[rec.ID] = rec
		}
	}
}

func (h *ObsidianBindingHandler) listCache() []obsidianbind.BindingRecord {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]obsidianbind.BindingRecord, 0, len(h.cache))
	for _, rec := range h.cache {
		out = append(out, rec)
	}
	return out
}

func decodeBindingList(raw string) []obsidianbind.BindingRecord {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return []obsidianbind.BindingRecord{}
	}
	var wrapper struct {
		Bindings []obsidianbind.BindingRecord `json:"bindings"`
		Items    []obsidianbind.BindingRecord `json:"items"`
	}
	if err := json.Unmarshal([]byte(trimmed), &wrapper); err == nil {
		if wrapper.Bindings != nil {
			return wrapper.Bindings
		}
		if wrapper.Items != nil {
			return wrapper.Items
		}
	}
	var list []obsidianbind.BindingRecord
	if err := json.Unmarshal([]byte(trimmed), &list); err == nil && list != nil {
		return list
	}
	return []obsidianbind.BindingRecord{}
}

func writeInvokeErr(w http.ResponseWriter, err error) {
	var ie *lwtkit.PluginInvokeError
	if errors.As(err, &ie) && ie.StatusCode >= 400 && ie.StatusCode < 600 {
		writeErr(w, ie.StatusCode, ie.Error())
		return
	}
	writeErr(w, http.StatusBadGateway, err.Error())
}
