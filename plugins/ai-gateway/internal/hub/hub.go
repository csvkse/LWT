package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/ai-gateway/internal/auth"
	"linuxwebtool.local/ai-gateway/internal/breaker"
	"linuxwebtool.local/ai-gateway/internal/config"
	"linuxwebtool.local/ai-gateway/internal/obs"
	"linuxwebtool.local/ai-gateway/internal/protocol"
	"linuxwebtool.local/ai-gateway/internal/ssrf"
	"linuxwebtool.local/ai-gateway/internal/store"
)

var channelIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,63}$`)

type Hub struct {
	Store          *store.Store
	Breaker        *breaker.Breaker
	Version        string
	Listen         string
	InternalSecret string
	UI             []byte
	StartedAt      time.Time
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if strings.HasPrefix(path, "/_control") {
		path = strings.TrimPrefix(path, "/_control")
		if path == "" {
			path = "/"
		}
		r.URL.Path = path
	}
	if path == "/health" {
		h.health(w, r)
		return
	}
	if path == "/api" || strings.HasPrefix(path, "/api/") {
		if !h.authorized(r) {
			writeErr(w, http.StatusUnauthorized, "unauthorized", "unauthorized")
			return
		}
		h.api(w, r, strings.TrimPrefix(path, "/api"))
		return
	}
	h.static(w, r, path)
}

func (h *Hub) health(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		return
	}
	snap := h.Store.Snapshot()
	writeOK(w, map[string]any{
		"ok":               true,
		"version":          h.Version,
		"listen":           h.Listen,
		"dataPlaneEnabled": snap.Settings.DataPlaneEnabled,
		"snapshotVersion":  snap.Version,
	})
}

func (h *Hub) authorized(r *http.Request) bool {
	if h.InternalSecret != "" && auth.VerifyInternalSecret(r.Header.Get("X-LWT-Internal-Secret"), h.InternalSecret) {
		return true
	}
	if authHeader := r.Header.Get("Authorization"); authHeader != "" {
		parts := strings.SplitN(authHeader, " ", 2)
		if len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") {
			if auth.ConstantTimeEqual(strings.TrimSpace(parts[1]), h.Store.AdminToken()) {
				return true
			}
		}
	}
	return false
}

func (h *Hub) static(w http.ResponseWriter, r *http.Request, path string) {
	switch path {
	case "/", "/index.html", "/ui", "/ui/", "/ui/index.html":
	default:
		writeErr(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(h.UI)
	}
}

func (h *Hub) api(w http.ResponseWriter, r *http.Request, path string) {
	path = strings.TrimSuffix(path, "/")
	switch {
	case path == "/status":
		h.status(w, r)
	case path == "/settings" || path == "/config":
		h.settings(w, r)
	case path == "/channels":
		h.channels(w, r)
	case strings.HasPrefix(path, "/channels/"):
		h.channelItem(w, r, strings.TrimPrefix(path, "/channels/"))
	case path == "/aliases" || path == "/routes":
		h.aliases(w, r)
	case path == "/aliases/batch" || path == "/routes/batch":
		h.aliasesBatch(w, r)
	case strings.HasPrefix(path, "/aliases/"):
		h.aliasItem(w, r, strings.TrimPrefix(path, "/aliases/"))
	case strings.HasPrefix(path, "/routes/"):
		h.aliasItem(w, r, strings.TrimPrefix(path, "/routes/"))
	case path == "/clients":
		h.clients(w, r)
	case strings.HasPrefix(path, "/clients/"):
		h.clientItem(w, r, strings.TrimPrefix(path, "/clients/"))
	case path == "/logs":
		h.logs(w, r)
	case path == "/audit":
		h.audit(w, r)
	default:
		writeErr(w, http.StatusNotFound, "not_found", "unknown control endpoint")
	}
}

func (h *Hub) status(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		return
	}
	snap := h.Store.Snapshot()
	active := 0
	for _, c := range snap.Clients {
		if c.Status == "active" {
			active++
		}
	}
	channels := make([]any, 0, len(snap.Channels))
	for _, ch := range snap.Channels {
		health, lastErr := h.channelHealth(ch)
		channels = append(channels, map[string]any{
			"id": ch.ID, "enabled": ch.Enabled, "health": health, "lastErrorCode": lastErr,
		})
	}
	writeOK(w, map[string]any{
		"ok":               true,
		"version":          h.Version,
		"listen":           h.Listen,
		"uptimeSeconds":    int64(time.Since(h.StartedAt).Seconds()),
		"dataPlaneEnabled": snap.Settings.DataPlaneEnabled,
		"snapshotVersion":  snap.Version,
		"channels":         channels,
		"channelCount":     len(snap.Channels),
		"aliasCount":       len(snap.Aliases),
		"clientActive":     active,
		"clientTotal":      len(snap.Clients),
	})
}

func (h *Hub) settings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		snap := h.Store.Snapshot()
		writeOK(w, map[string]any{"settings": snap.Settings, "version": snap.Version})
	case http.MethodPut, http.MethodPost:
		body, err := readControlBody(w, r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid request body")
			return
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(body, &raw); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "request body must be a JSON object")
			return
		}
		confirm := false
		if v, ok := raw["confirm"]; ok {
			_ = json.Unmarshal(v, &confirm)
		}
		if !confirm {
			writeErr(w, http.StatusBadRequest, "confirmation_required", "confirm=true is required")
			return
		}
		delete(raw, "confirm")
		allowed := map[string]bool{
			"dataPlaneEnabled": true, "maxBodyBytes": true, "maxResponseBytes": true,
			"maxConcurrency": true, "connectTimeoutMs": true, "tlsHandshakeTimeoutMs": true,
			"firstByteTimeoutMs": true, "streamIdleTimeoutMs": true, "nonStreamTimeoutMs": true,
			"maxStreamDurationMs": true, "defaultCooldownMs": true, "circuitFailureThreshold": true,
			"circuitWindowMs": true, "allowPrivateUpstreamsDefault": true, "allowPassthroughModels": true, "logLevel": true,
		}
		for k := range raw {
			if !allowed[k] {
				writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("unknown setting %q", k))
				return
			}
		}
		nextSettings, version, err := h.Store.UpdateSettings(func(cur *config.Settings) error {
			b, err := json.Marshal(cur)
			if err != nil {
				return err
			}
			var m map[string]json.RawMessage
			if err := json.Unmarshal(b, &m); err != nil {
				return err
			}
			for k, v := range raw {
				m[k] = v
			}
			nb, err := json.Marshal(m)
			if err != nil {
				return err
			}
			var merged config.Settings
			if err := json.Unmarshal(nb, &merged); err != nil {
				return err
			}
			*cur = merged
			return nil
		})
		if err != nil {
			if errors.Is(err, store.ErrConflict) {
				writeErr(w, http.StatusConflict, "conflict", err.Error())
			} else {
				writeErr(w, http.StatusBadRequest, "invalid_request", obs.SanitizeError(err.Error()))
			}
			return
		}
		_ = h.Store.AppendAudit("settings.put", "settings", "ok")
		writeOK(w, map[string]any{"settings": nextSettings, "version": version})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
	}
}

type channelRequest struct {
	ID                     string            `json:"id"`
	Name                   string            `json:"name"`
	UpstreamProtocol       string            `json:"upstreamProtocol"`
	BaseURL                string            `json:"baseUrl"`
	AuthStyle              string            `json:"authStyle"`
	APIKey                 string            `json:"apiKey"`
	APIKeys                []string          `json:"apiKeys"`
	ClearKey               bool              `json:"clearKey"`
	Enabled                *bool             `json:"enabled"`
	AllowInsecureHTTP      bool              `json:"allowInsecureHttp"`
	AllowPrivate           bool              `json:"allowPrivate"`
	Priority               *int              `json:"priority"`
	AllowedModels          []string          `json:"allowedModels"`
	ExtraHeaders           map[string]string `json:"extraHeaders"`
	TimeoutMs              int               `json:"timeoutMs"`
	AllowPassthroughModels bool              `json:"allowPassthroughModels"`
	Confirm                bool              `json:"confirm"`
}

func (h *Hub) channels(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		snap := h.Store.Snapshot()
		list := make([]any, 0, len(snap.Channels))
		for _, ch := range snap.Channels {
			list = append(list, h.channelView(snap, ch))
		}
		writeOK(w, map[string]any{"channels": list})
	case http.MethodPut, http.MethodPost:
		body, err := readControlBody(w, r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid request body")
			return
		}
		var req channelRequest
		if err := json.Unmarshal(body, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid channel payload")
			return
		}
		if !req.Confirm {
			writeErr(w, http.StatusBadRequest, "confirmation_required", "confirm=true is required")
			return
		}
		if !channelIDRe.MatchString(req.ID) {
			writeErr(w, http.StatusBadRequest, "invalid_request", "id must match ^[a-z0-9][a-z0-9_-]{1,63}$")
			return
		}
		if strings.TrimSpace(req.Name) == "" {
			writeErr(w, http.StatusBadRequest, "invalid_request", "name is required")
			return
		}
		if !protocol.ValidProtocol(req.UpstreamProtocol) {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid upstreamProtocol")
			return
		}
		switch req.AuthStyle {
		case "bearer", "x-api-key", "x-goog-api-key":
		default:
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid authStyle")
			return
		}
		if req.TimeoutMs != 0 && (req.TimeoutMs < 1000 || req.TimeoutMs > 600000) {
			writeErr(w, http.StatusBadRequest, "invalid_request", "timeoutMs must be between 1000 and 600000")
			return
		}
		if req.ClearKey && (req.APIKey != "" || len(req.APIKeys) > 0) {
			writeErr(w, http.StatusBadRequest, "invalid_request", "apiKey and clearKey cannot both be set")
			return
		}
		if req.APIKey != "" && len(req.APIKeys) > 0 {
			writeErr(w, http.StatusBadRequest, "invalid_request", "apiKey and apiKeys cannot both be set")
			return
		}
		if len(req.APIKeys) > 50 {
			writeErr(w, http.StatusBadRequest, "invalid_request", "apiKeys supports at most 50 keys")
			return
		}
		for _, k := range req.APIKeys {
			tk := strings.TrimSpace(k)
			if tk == "" || len(tk) > 8192 || strings.ContainsAny(tk, "\r\n") {
				writeErr(w, http.StatusBadRequest, "invalid_request", "apiKeys contains an invalid key")
				return
			}
		}
		for hk := range req.ExtraHeaders {
			lk := strings.ToLower(strings.TrimSpace(hk))
			if lk == "" || lk == "host" || lk == "cookie" || lk == "authorization" || lk == "x-api-key" ||
				lk == "x-goog-api-key" || lk == "content-type" || lk == "content-length" || strings.HasPrefix(lk, "x-lwt-") {
				writeErr(w, http.StatusBadRequest, "invalid_request", "extraHeaders contains a forbidden header")
				return
			}
		}
		policy := ssrf.Policy{
			AllowInsecureHTTP: req.AllowInsecureHTTP,
			AllowPrivate:      req.AllowPrivate || h.Store.Snapshot().Settings.AllowPrivateUpstreamsDefault,
		}
		guard := ssrf.NewGuard(policy)
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		err = guard.ValidateBaseURL(ctx, req.BaseURL)
		cancel()
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", obs.SanitizeError(err.Error()))
			return
		}
		existing, exists := h.Store.Snapshot().Channels[req.ID]
		enabled := true
		if req.Enabled != nil {
			enabled = *req.Enabled
		} else if exists {
			enabled = existing.Enabled
		}
		priority := 0
		if req.Priority != nil {
			priority = *req.Priority
		}
		ch := store.Channel{
			ID:                     req.ID,
			Name:                   strings.TrimSpace(req.Name),
			UpstreamProtocol:       req.UpstreamProtocol,
			BaseURL:                strings.TrimSpace(req.BaseURL),
			AuthStyle:              req.AuthStyle,
			Enabled:                enabled,
			AllowInsecureHTTP:      req.AllowInsecureHTTP,
			AllowPrivate:           req.AllowPrivate,
			Priority:               priority,
			AllowedModels:          req.AllowedModels,
			ExtraHeaders:           req.ExtraHeaders,
			TimeoutMs:              req.TimeoutMs,
			AllowPassthroughModels: req.AllowPassthroughModels,
		}
		saved, version, err := h.Store.PutChannelWithKeys(ch, req.APIKey, req.APIKeys, req.ClearKey)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "internal_error", obs.SanitizeError(err.Error()))
			return
		}
		h.Breaker.SetDisabled(saved.ID, !saved.Enabled)
		_ = h.Store.AppendAudit("channel.put", saved.ID, "ok")
		snap := h.Store.Snapshot()
		writeOK(w, map[string]any{"channel": h.channelView(snap, saved), "version": version})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
	}
}

func (h *Hub) channelView(snap *store.Snapshot, ch store.Channel) map[string]any {
	health, lastErr := h.channelHealth(ch)
	v := map[string]any{
		"id":                     ch.ID,
		"name":                   ch.Name,
		"upstreamProtocol":       ch.UpstreamProtocol,
		"baseUrl":                ch.BaseURL,
		"authStyle":              ch.AuthStyle,
		"enabled":                ch.Enabled,
		"hasKey":                 snap.HasKey(ch.ID),
		"keyCount":               snap.KeyCount(ch.ID),
		"health":                 health,
		"allowInsecureHttp":      ch.AllowInsecureHTTP,
		"allowPrivate":           ch.AllowPrivate,
		"priority":               ch.Priority,
		"timeoutMs":              ch.TimeoutMs,
		"allowedModels":          ch.AllowedModels,
		"allowPassthroughModels": ch.AllowPassthroughModels,
		"modelsCount":            len(ch.SyncedModels),
		"modelsSyncedAt":         ch.ModelsSyncedAt,
		"createdAt":              ch.CreatedAt,
		"updatedAt":              ch.UpdatedAt,
	}
	synced := ch.SyncedModels
	if synced == nil {
		synced = []string{}
	}
	v["syncedModels"] = synced
	if lastErr != "" {
		v["lastErrorCode"] = lastErr
	}
	return v
}

func (h *Hub) channelHealth(ch store.Channel) (string, string) {
	if !ch.Enabled {
		return "disabled", ""
	}
	st, lastErr := h.Breaker.State(ch.ID)
	switch st {
	case breaker.StateOpen:
		return "open", obs.SanitizeError(lastErr)
	case breaker.StateHalfOpen:
		return "half_open", obs.SanitizeError(lastErr)
	case breaker.StateDisabled:
		return "disabled", ""
	default:
		if lastErr != "" {
			return "degraded", obs.SanitizeError(lastErr)
		}
		return "healthy", ""
	}
}

func (h *Hub) channelItem(w http.ResponseWriter, r *http.Request, rest string) {
	parts := strings.Split(rest, "/")
	id, err := url.PathUnescape(parts[0])
	if err != nil || id == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid channel id")
		return
	}
	if len(parts) == 2 {
		switch parts[1] {
		case "test":
			if r.Method != http.MethodPost {
				writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
				return
			}
			h.testChannel(w, r, id)
			return
		case "sync-models":
			if r.Method != http.MethodPost {
				writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
				return
			}
			h.syncChannelModels(w, r, id)
			return
		case "models":
			if r.Method != http.MethodGet {
				writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
				return
			}
			h.channelModels(w, r, id)
			return
		case "reset-breaker", "reset-health":
			if r.Method != http.MethodPost {
				writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
				return
			}
			h.resetChannelBreaker(w, r, id)
			return
		}
	}
	if len(parts) != 1 {
		writeErr(w, http.StatusNotFound, "not_found", "unknown channel endpoint")
		return
	}
	switch r.Method {
	case http.MethodGet:
		snap := h.Store.Snapshot()
		ch, ok := snap.Channels[id]
		if !ok {
			writeErr(w, http.StatusNotFound, "not_found", "channel not found")
			return
		}
		writeOK(w, map[string]any{"channel": h.channelView(snap, ch)})
	case http.MethodDelete:
		_, err := h.Store.DeleteChannel(id)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				writeErr(w, http.StatusNotFound, "not_found", "channel not found")
			} else if errors.Is(err, store.ErrConflict) {
				writeErr(w, http.StatusConflict, "conflict", "channel is referenced by an alias")
			} else {
				writeErr(w, http.StatusInternalServerError, "internal_error", "failed to delete channel")
			}
			return
		}
		h.Breaker.Reset(id)
		_ = h.Store.AppendAudit("channel.delete", id, "ok")
		writeOK(w, map[string]any{})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
	}
}

func (h *Hub) testChannel(w http.ResponseWriter, r *http.Request, id string) {
	snap := h.Store.Snapshot()
	ch, ok := snap.Channels[id]
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "channel not found")
		return
	}
	start := time.Now()
	policy := ssrf.Policy{AllowInsecureHTTP: ch.AllowInsecureHTTP, AllowPrivate: ch.AllowPrivate || snap.Settings.AllowPrivateUpstreamsDefault}
	guard := ssrf.NewGuard(policy)
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	fail := func(status int, msg string) {
		_ = h.Store.AppendAudit("channel.test", id, "fail")
		writeOK(w, map[string]any{
			"ok":         false,
			"statusCode": status,
			"latencyMs":  time.Since(start).Milliseconds(),
			"message":    obs.SanitizeError(msg),
		})
	}
	if err := guard.ValidateBaseURL(ctx, ch.BaseURL); err != nil {
		fail(0, ssrfMessage(err))
		return
	}
	var targetURL string
	var err error
	switch ch.UpstreamProtocol {
	case protocol.ProtoAnthropic:
		targetURL, err = protocol.AnthropicModelsURL(ch.BaseURL)
	case protocol.ProtoGemini:
		targetURL, err = protocol.GeminiModelsURL(ch.BaseURL)
	default:
		targetURL, err = protocol.OpenAIModelsURL(ch.BaseURL)
	}
	if err != nil {
		fail(0, "invalid upstream base URL")
		return
	}
	client := guard.NewHTTPClient(ssrf.ClientSettings{
		ConnectTimeout:      3 * time.Second,
		TLSHandshakeTimeout: 3 * time.Second,
		FirstByteTimeout:    5 * time.Second,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		fail(0, "failed to build probe request")
		return
	}
	req.Header.Set("User-Agent", "lwt-ai-gateway/"+h.Version)
	req.Header.Set("Accept", "application/json")
	if snap.HasKey(ch.ID) {
		if key, derr := snap.DecryptChannelKey(ch.ID); derr == nil {
			switch ch.AuthStyle {
			case "bearer":
				req.Header.Set("Authorization", "Bearer "+key)
			case "x-api-key":
				req.Header.Set("x-api-key", key)
			case "x-goog-api-key":
				req.Header.Set("x-goog-api-key", key)
			}
		}
	}
	if ch.UpstreamProtocol == protocol.ProtoAnthropic {
		req.Header.Set("anthropic-version", "2023-06-01")
	}
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, ssrf.ErrRedirect) {
			fail(0, "redirect rejected")
		} else if errors.Is(err, ssrf.ErrBlockedIP) {
			fail(0, "target blocked by SSRF policy")
		} else if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			fail(0, "probe timed out")
		} else {
			fail(0, "probe request failed")
		}
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if ch.Enabled {
			h.Breaker.Record(ch.ID, breaker.OutcomeSuccess, "", 0)
		}
		_ = h.Store.AppendAudit("channel.test", id, "ok")
		writeOK(w, map[string]any{
			"ok":         true,
			"statusCode": resp.StatusCode,
			"latencyMs":  time.Since(start).Milliseconds(),
			"message":    "ok",
		})
		return
	}
	msg := fmt.Sprintf("upstream returned HTTP %d", resp.StatusCode)
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		msg = "upstream authentication failed"
	}
	fail(resp.StatusCode, msg)
}

func (h *Hub) channelModels(w http.ResponseWriter, r *http.Request, id string) {
	snap := h.Store.Snapshot()
	ch, ok := snap.Channels[id]
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "channel not found")
		return
	}
	models := ch.SyncedModels
	if models == nil {
		models = []string{}
	}
	writeOK(w, map[string]any{
		"models":         models,
		"count":          len(models),
		"modelsSyncedAt": ch.ModelsSyncedAt,
	})
}

func (h *Hub) resetChannelBreaker(w http.ResponseWriter, r *http.Request, id string) {
	snap := h.Store.Snapshot()
	ch, ok := snap.Channels[id]
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "channel not found")
		return
	}
	h.Breaker.Reset(id)
	if !ch.Enabled {
		h.Breaker.SetDisabled(id, true)
	}
	_ = h.Store.AppendAudit("channel.reset_breaker", id, "ok")
	writeOK(w, map[string]any{"channel": h.channelView(snap, ch)})
}

func (h *Hub) syncChannelModels(w http.ResponseWriter, r *http.Request, id string) {
	snap := h.Store.Snapshot()
	ch, ok := snap.Channels[id]
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "channel not found")
		return
	}
	fail := func(status int, code, msg string) {
		_ = h.Store.AppendAudit("channel.sync_models", id, "fail")
		writeErr(w, status, code, obs.SanitizeError(msg))
	}
	policy := ssrf.Policy{AllowInsecureHTTP: ch.AllowInsecureHTTP, AllowPrivate: ch.AllowPrivate || snap.Settings.AllowPrivateUpstreamsDefault}
	guard := ssrf.NewGuard(policy)
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	if err := guard.ValidateBaseURL(ctx, ch.BaseURL); err != nil {
		fail(http.StatusBadRequest, "invalid_request", ssrfMessage(err))
		return
	}
	var targetURL string
	var err error
	switch ch.UpstreamProtocol {
	case protocol.ProtoAnthropic:
		targetURL, err = protocol.AnthropicModelsURL(ch.BaseURL)
	case protocol.ProtoGemini:
		targetURL, err = protocol.GeminiModelsURL(ch.BaseURL)
	default:
		targetURL, err = protocol.OpenAIModelsURL(ch.BaseURL)
	}
	if err != nil {
		fail(http.StatusBadRequest, "invalid_request", "invalid upstream base URL")
		return
	}
	keys := []string{""}
	if snap.HasKey(ch.ID) {
		decrypted, derr := snap.DecryptChannelKeys(ch.ID)
		if derr != nil || len(decrypted) == 0 {
			fail(http.StatusBadGateway, "sync_failed", "upstream credential unavailable")
			return
		}
		keys = decrypted
	}
	client := guard.NewHTTPClient(ssrf.ClientSettings{
		ConnectTimeout:      3 * time.Second,
		TLSHandshakeTimeout: 3 * time.Second,
		FirstByteTimeout:    5 * time.Second,
	})
	var lastMsg string
	for _, key := range keys {
		req, rerr := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if rerr != nil {
			fail(http.StatusBadGateway, "sync_failed", "failed to build probe request")
			return
		}
		req.Header.Set("User-Agent", "lwt-ai-gateway/"+h.Version)
		req.Header.Set("Accept", "application/json")
		if key != "" {
			switch ch.AuthStyle {
			case "bearer":
				req.Header.Set("Authorization", "Bearer "+key)
			case "x-api-key":
				req.Header.Set("x-api-key", key)
			case "x-goog-api-key":
				req.Header.Set("x-goog-api-key", key)
			}
		}
		if ch.UpstreamProtocol == protocol.ProtoAnthropic {
			req.Header.Set("anthropic-version", "2023-06-01")
		}
		for hk, hv := range sanitizeExtraHeaders(ch.ExtraHeaders) {
			req.Header.Set(hk, hv)
		}
		resp, derr := client.Do(req)
		if derr != nil {
			if errors.Is(derr, ssrf.ErrRedirect) {
				fail(http.StatusBadGateway, "sync_failed", "redirect rejected")
			} else if errors.Is(derr, ssrf.ErrBlockedIP) {
				fail(http.StatusBadGateway, "sync_failed", "target blocked by SSRF policy")
			} else if errors.Is(derr, context.DeadlineExceeded) || isTimeoutErr(derr) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
				fail(http.StatusGatewayTimeout, "sync_failed", "probe timed out")
			} else {
				fail(http.StatusBadGateway, "sync_failed", "probe request failed")
			}
			return
		}
		body, rerr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		_ = resp.Body.Close()
		if rerr != nil {
			lastMsg = "failed to read upstream response"
			continue
		}
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			lastMsg = "upstream authentication failed"
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			fail(http.StatusBadGateway, "sync_failed", fmt.Sprintf("upstream returned HTTP %d", resp.StatusCode))
			return
		}
		models, perr := parseSyncedModels(body)
		if perr != nil {
			fail(http.StatusBadGateway, "sync_failed", "upstream response format is not supported")
			return
		}
		syncedAt := time.Now().UTC().Format(time.RFC3339)
		_, version, uerr := h.Store.UpdateChannelModels(id, models, syncedAt)
		if uerr != nil {
			fail(http.StatusInternalServerError, "internal_error", "failed to persist synced models")
			return
		}
		_ = h.Store.AppendAudit("channel.sync_models", id, "ok")
		writeOK(w, map[string]any{
			"models":         models,
			"count":          len(models),
			"modelsSyncedAt": syncedAt,
			"version":        version,
		})
		return
	}
	if lastMsg == "" {
		lastMsg = "probe request failed"
	}
	fail(http.StatusBadGateway, "sync_failed", lastMsg)
}

func isTimeoutErr(err error) bool {
	var ne interface{ Timeout() bool }
	return errors.As(err, &ne) && ne.Timeout()
}

func parseSyncedModels(body []byte) ([]string, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil || m == nil {
		return nil, errors.New("response is not a JSON object")
	}
	seen := map[string]bool{}
	out := make([]string, 0)
	add := func(raw string) {
		raw = strings.TrimSpace(raw)
		raw = strings.TrimPrefix(raw, "models/")
		raw = strings.TrimSpace(raw)
		if raw == "" || seen[raw] {
			return
		}
		runes := []rune(raw)
		if len(runes) > 200 {
			raw = string(runes[:200])
		}
		if seen[raw] {
			return
		}
		seen[raw] = true
		out = append(out, raw)
	}
	sawList := false
	if data, ok := m["data"].([]any); ok {
		sawList = true
		for _, entry := range data {
			if em, ok := entry.(map[string]any); ok {
				if id, ok := em["id"].(string); ok {
					add(id)
				}
			}
		}
	}
	if models, ok := m["models"].([]any); ok {
		sawList = true
		for _, entry := range models {
			if em, ok := entry.(map[string]any); ok {
				if name, ok := em["name"].(string); ok {
					add(name)
				} else if id, ok := em["id"].(string); ok {
					add(id)
				}
			}
		}
	}
	if !sawList {
		return nil, errors.New("response format is not supported")
	}
	sort.Strings(out)
	if len(out) > 5000 {
		out = out[:5000]
	}
	return out, nil
}

func sanitizeExtraHeaders(in map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range in {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || lk == "host" || lk == "cookie" || lk == "authorization" || lk == "x-api-key" ||
			lk == "x-goog-api-key" || lk == "content-length" || lk == "content-type" || strings.HasPrefix(lk, "x-lwt-") ||
			strings.HasPrefix(lk, "x-forwarded-") {
			continue
		}
		out[k] = v
	}
	return out
}

func ssrfMessage(err error) string {
	switch {
	case errors.Is(err, ssrf.ErrURLUserInfo):
		return "baseUrl must not contain userinfo"
	case errors.Is(err, ssrf.ErrURLQuery):
		return "baseUrl must not contain query or fragment"
	case errors.Is(err, ssrf.ErrURLScheme):
		return "baseUrl scheme is not allowed"
	case errors.Is(err, ssrf.ErrBlockedIP):
		return "target address blocked by SSRF policy"
	default:
		return "baseUrl validation failed"
	}
}

type aliasRequest struct {
	Alias           string              `json:"alias"`
	Enabled         *bool               `json:"enabled"`
	Strategy        string              `json:"strategy"`
	Targets         []store.AliasTarget `json:"targets"`
	ContextWindow   int                 `json:"contextWindow"`
	MaxOutputTokens int                 `json:"maxOutputTokens"`
	Confirm         bool                `json:"confirm"`
}

func (h *Hub) aliases(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		snap := h.Store.Snapshot()
		writeOK(w, map[string]any{"aliases": snap.SortedAliases()})
	case http.MethodPut, http.MethodPost:
		body, err := readControlBody(w, r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid request body")
			return
		}
		var req aliasRequest
		if err := json.Unmarshal(body, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid alias payload")
			return
		}
		if !req.Confirm {
			writeErr(w, http.StatusBadRequest, "confirmation_required", "confirm=true is required")
			return
		}
		if req.Alias == "" || len(req.Alias) > 200 || strings.ContainsAny(req.Alias, " \t\r\n") {
			writeErr(w, http.StatusBadRequest, "invalid_request", "alias is required and must not contain whitespace")
			return
		}
		if req.Strategy == "" {
			req.Strategy = "priority"
		}
		if req.Strategy != "priority" {
			writeErr(w, http.StatusBadRequest, "invalid_request", "only strategy=priority is supported")
			return
		}
		if len(req.Targets) == 0 {
			writeErr(w, http.StatusBadRequest, "invalid_request", "targets must contain at least one entry")
			return
		}
		snap := h.Store.Snapshot()
		for _, t := range req.Targets {
			if _, ok := snap.Channels[t.ChannelID]; !ok {
				writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("unknown channel %q", t.ChannelID))
				return
			}
			if strings.TrimSpace(t.UpstreamModel) == "" {
				writeErr(w, http.StatusBadRequest, "invalid_request", "upstreamModel is required")
				return
			}
		}
		enabled := true
		if req.Enabled != nil {
			enabled = *req.Enabled
		} else if prev, ok := snap.Aliases[req.Alias]; ok {
			enabled = prev.Enabled
		}
		saved, version, err := h.Store.PutAlias(store.Alias{
			Alias: req.Alias, Enabled: enabled, Strategy: req.Strategy, Targets: req.Targets,
			ContextWindow: req.ContextWindow, MaxOutputTokens: req.MaxOutputTokens,
		})
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", obs.SanitizeError(err.Error()))
			return
		}
		_ = h.Store.AppendAudit("alias.put", saved.Alias, "ok")
		writeOK(w, map[string]any{"alias": saved, "version": version})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
	}
}

type aliasBatchRequest struct {
	Aliases   []aliasRequest `json:"aliases"`
	ChannelID string         `json:"channelId"`
	Models    []string       `json:"models"`
	Enabled   *bool          `json:"enabled"`
	Strategy  string         `json:"strategy"`
	Priority  *int           `json:"priority"`
	Confirm   bool           `json:"confirm"`
}

func (h *Hub) aliasesBatch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodPut {
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		return
	}
	body, err := readControlBody(w, r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid request body")
		return
	}
	var req aliasBatchRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid alias batch payload")
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "confirmation_required", "confirm=true is required")
		return
	}
	items := make([]store.Alias, 0)
	if len(req.Aliases) > 0 {
		for _, item := range req.Aliases {
			enabled := true
			if item.Enabled != nil {
				enabled = *item.Enabled
			}
			strategy := item.Strategy
			if strategy == "" {
				strategy = "priority"
			}
			items = append(items, store.Alias{
				Alias: item.Alias, Enabled: enabled, Strategy: strategy, Targets: item.Targets,
				ContextWindow: item.ContextWindow, MaxOutputTokens: item.MaxOutputTokens,
			})
		}
	} else {
		if strings.TrimSpace(req.ChannelID) == "" || len(req.Models) == 0 {
			writeErr(w, http.StatusBadRequest, "invalid_request", "provide aliases or channelId with models")
			return
		}
		enabled := true
		if req.Enabled != nil {
			enabled = *req.Enabled
		}
		strategy := req.Strategy
		if strategy == "" {
			strategy = "priority"
		}
		priority := 1
		if req.Priority != nil {
			priority = *req.Priority
		}
		seen := map[string]bool{}
		for _, model := range req.Models {
			model = strings.TrimSpace(model)
			if model == "" || seen[model] {
				continue
			}
			seen[model] = true
			items = append(items, store.Alias{
				Alias:    model,
				Enabled:  enabled,
				Strategy: strategy,
				Targets: []store.AliasTarget{{
					ChannelID:     strings.TrimSpace(req.ChannelID),
					UpstreamModel: model,
					Priority:      priority,
				}},
			})
		}
	}
	if len(items) == 0 {
		writeErr(w, http.StatusBadRequest, "invalid_request", "no aliases to save")
		return
	}
	created, updated, version, err := h.Store.PutAliases(items)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", obs.SanitizeError(err.Error()))
		return
	}
	_ = h.Store.AppendAudit("alias.batch", strconv.Itoa(len(items)), "ok")
	writeOK(w, map[string]any{
		"created": created,
		"updated": updated,
		"count":   len(items),
		"version": version,
	})
}

func (h *Hub) aliasItem(w http.ResponseWriter, r *http.Request, rest string) {
	alias, err := url.PathUnescape(rest)
	if err != nil || alias == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid alias")
		return
	}
	switch r.Method {
	case http.MethodDelete:
		_, err := h.Store.DeleteAlias(alias)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				writeErr(w, http.StatusNotFound, "not_found", "alias not found")
			} else {
				writeErr(w, http.StatusInternalServerError, "internal_error", "failed to delete alias")
			}
			return
		}
		_ = h.Store.AppendAudit("alias.delete", alias, "ok")
		writeOK(w, map[string]any{})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
	}
}

type clientRequest struct {
	Name             string   `json:"name"`
	AllowedAliases   []string `json:"allowedAliases"`
	AllowedProtocols []string `json:"allowedProtocols"`
	RateLimitRpm     int      `json:"rateLimitRpm"`
	Confirm          bool     `json:"confirm"`
}

func (h *Hub) clients(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		snap := h.Store.Snapshot()
		list := make([]map[string]any, 0, len(snap.Clients))
		for _, c := range snap.Clients {
			list = append(list, clientView(c))
		}
		writeOK(w, map[string]any{"clients": list})
	case http.MethodPost, http.MethodPut:
		body, err := readControlBody(w, r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid request body")
			return
		}
		var req clientRequest
		if err := json.Unmarshal(body, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid client payload")
			return
		}
		if !req.Confirm {
			writeErr(w, http.StatusBadRequest, "confirmation_required", "confirm=true is required")
			return
		}
		if strings.TrimSpace(req.Name) == "" {
			writeErr(w, http.StatusBadRequest, "invalid_request", "name is required")
			return
		}
		if req.RateLimitRpm < 0 || req.RateLimitRpm > 100000 {
			writeErr(w, http.StatusBadRequest, "invalid_request", "rateLimitRpm must be between 1 and 100000")
			return
		}
		for _, p := range req.AllowedProtocols {
			if !protocol.ValidProtocol(p) {
				writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("invalid allowedProtocols entry %q", p))
				return
			}
		}
		ck, plaintext, version, err := h.Store.CreateClient(strings.TrimSpace(req.Name), req.AllowedAliases, req.AllowedProtocols, req.RateLimitRpm)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "internal_error", "failed to create client key")
			return
		}
		_ = h.Store.AppendAudit("client.create", ck.ID, "ok")
		writeOK(w, map[string]any{
			"id":      ck.ID,
			"apiKey":  plaintext,
			"warning": "This key is shown only once. Store it securely.",
			"version": version,
			"client":  clientView(ck),
		})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
	}
}

func clientView(c store.ClientKey) map[string]any {
	v := map[string]any{
		"id":               c.ID,
		"name":             c.Name,
		"status":           c.Status,
		"allowedAliases":   c.AllowedAliases,
		"allowedProtocols": c.AllowedProtocols,
		"rateLimitRpm":     c.RateLimitRpm,
		"createdAt":        c.CreatedAt,
	}
	if c.LastUsedAt != "" {
		v["lastUsedAt"] = c.LastUsedAt
	}
	return v
}

func (h *Hub) clientItem(w http.ResponseWriter, r *http.Request, rest string) {
	parts := strings.Split(rest, "/")
	id, err := url.PathUnescape(parts[0])
	if err != nil || id == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid client id")
		return
	}
	revoke := r.Method == http.MethodDelete || (len(parts) == 2 && parts[1] == "revoke" && r.Method == http.MethodPost)
	if !revoke {
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		return
	}
	if len(parts) > 2 || (len(parts) == 2 && parts[1] != "revoke") {
		writeErr(w, http.StatusNotFound, "not_found", "unknown client endpoint")
		return
	}
	_, err = h.Store.RevokeClient(id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, "not_found", "client key not found")
		} else {
			writeErr(w, http.StatusInternalServerError, "internal_error", "failed to revoke client key")
		}
		return
	}
	_ = h.Store.AppendAudit("client.revoke", id, "ok")
	writeOK(w, map[string]any{})
}

func (h *Hub) logs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		return
	}
	limit := parseLimit(r.URL.Query().Get("limit"), 100, 500)
	writeOK(w, map[string]any{"logs": h.Store.Logs(limit)})
}

func (h *Hub) audit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		return
	}
	limit := parseLimit(r.URL.Query().Get("limit"), 100, 500)
	writeOK(w, map[string]any{"audit": h.Store.Audits(limit)})
}

func parseLimit(raw string, def, max int) int {
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return def
	}
	if n > max {
		return max
	}
	return n
}

func readControlBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	if r.Body == nil {
		return nil, errors.New("empty body")
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return nil, errors.New("empty body")
	}
	return body, nil
}

func writeOK(w http.ResponseWriter, fields map[string]any) {
	fields["ok"] = true
	writeJSON(w, http.StatusOK, fields)
}

func writeErr(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"ok": false,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	_, _ = w.Write(b)
}
