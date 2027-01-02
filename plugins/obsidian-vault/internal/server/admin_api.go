package server

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"lwt/obsidian-vault/internal/auth"
)

// requireAdminSession 严格保护管理员端点（/api/v1/api-keys*、/api/v1/audit），
// 显式拒绝携带外部 Bearer / X-Obsidian-Api-Key Token 或来自 plugin_bearer 通道的请求，防止自举提权。
func (s *Server) requireAdminSession(w http.ResponseWriter, r *http.Request) bool {
	authHdr := strings.TrimSpace(r.Header.Get("Authorization"))
	obsKeyHdr := strings.TrimSpace(r.Header.Get("X-Obsidian-Api-Key"))
	authMode := strings.ToLower(strings.TrimSpace(r.Header.Get("X-LWT-Auth-Mode")))
	qToken := strings.TrimSpace(r.URL.Query().Get("token"))
	qApiKey := strings.TrimSpace(r.URL.Query().Get("api_key"))

	isExternalToken := obsKeyHdr != "" ||
		authMode == "plugin_bearer" ||
		strings.HasPrefix(strings.ToLower(authHdr), "bearer ") ||
		strings.HasPrefix(authHdr, auth.TokenPrefix) ||
		strings.HasPrefix(qToken, auth.TokenPrefix) ||
		strings.HasPrefix(qApiKey, auth.TokenPrefix)

	if isExternalToken {
		s.logAudit(auth.AuditEntry{
			Channel:    auth.ChannelREST,
			ClientIP:   extractClientIP(r),
			Action:     "admin." + strings.ToLower(r.Method) + " " + r.URL.Path,
			Outcome:    "deny",
			Reason:     "external_token_forbidden_on_admin_endpoint",
			HTTPStatus: http.StatusForbidden,
		})
		writeError(w, http.StatusForbidden, "external API tokens are not permitted to access admin key/audit endpoints")
		return false
	}
	return true
}

func (s *Server) handleAdminApiKeyPresets(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdminSession(w, r) {
		return
	}
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"presets":      auth.Presets(),
		"capabilities": auth.AllCapabilities(),
		"channels":     []string{auth.ChannelREST, auth.ChannelMCP},
	})
}

func (s *Server) handleAdminApiKeys(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdminSession(w, r) {
		return
	}
	if s.tokens == nil {
		writeError(w, http.StatusServiceUnavailable, "token store not initialized")
		return
	}

	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"keys": s.tokens.List()})

	case http.MethodPost:
		var req auth.CreateKeyRequest
		if err := readJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request payload: "+err.Error())
			return
		}
		rec, rawKey, err := s.tokens.Create(req)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.logAudit(auth.AuditEntry{
			Channel:    "admin",
			TokenID:    rec.ID,
			ClientIP:   extractClientIP(r),
			Action:     "admin.api_key.create",
			Outcome:    "allow",
			HTTPStatus: http.StatusCreated,
		})
		writeJSON(w, http.StatusCreated, map[string]any{
			"key":    rec,
			"rawKey": rawKey,
		})

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) handleAdminApiKeyItem(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdminSession(w, r) {
		return
	}
	if s.tokens == nil {
		writeError(w, http.StatusServiceUnavailable, "token store not initialized")
		return
	}

	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/api-keys/")
	rest = strings.Trim(rest, "/")
	if rest == "" {
		writeError(w, http.StatusBadRequest, "missing api key id")
		return
	}
	if rest == "presets" {
		s.handleAdminApiKeyPresets(w, r)
		return
	}

	parts := strings.Split(rest, "/")
	id := parts[0]

	// POST /api/v1/api-keys/{id}/toggle
	if len(parts) == 2 && parts[1] == "toggle" {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		cur, ok := s.tokens.Get(id)
		if !ok {
			writeError(w, http.StatusNotFound, "api key not found")
			return
		}
		nextEnabled := !cur.IsEnabled
		if r.ContentLength != 0 {
			var body struct {
				IsEnabled *bool `json:"isEnabled"`
			}
			if err := readJSON(r, &body); err == nil && body.IsEnabled != nil {
				nextEnabled = *body.IsEnabled
			}
		}
		updated, err := s.tokens.SetEnabled(id, nextEnabled)
		if err != nil {
			if errors.Is(err, auth.ErrTokenNotFound) {
				writeError(w, http.StatusNotFound, err.Error())
				return
			}
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.logAudit(auth.AuditEntry{
			Channel:    "admin",
			TokenID:    id,
			ClientIP:   extractClientIP(r),
			Action:     "admin.api_key.toggle",
			Outcome:    "allow",
			HTTPStatus: http.StatusOK,
		})
		writeJSON(w, http.StatusOK, map[string]any{"key": updated})
		return
	}

	// POST /api/v1/api-keys/{id}/rotate
	if len(parts) == 2 && parts[1] == "rotate" {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		updated, rawKey, err := s.tokens.Rotate(id)
		if err != nil {
			if errors.Is(err, auth.ErrTokenNotFound) {
				writeError(w, http.StatusNotFound, err.Error())
				return
			}
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.logAudit(auth.AuditEntry{
			Channel:    "admin",
			TokenID:    id,
			ClientIP:   extractClientIP(r),
			Action:     "admin.api_key.rotate",
			Outcome:    "allow",
			HTTPStatus: http.StatusOK,
		})
		writeJSON(w, http.StatusOK, map[string]any{
			"key":    updated,
			"rawKey": rawKey,
		})
		return
	}

	if len(parts) != 1 {
		writeError(w, http.StatusNotFound, "not found")
		return
	}

	switch r.Method {
	case http.MethodGet:
		rec, ok := s.tokens.Get(id)
		if !ok {
			writeError(w, http.StatusNotFound, "api key not found")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"key": rec})

	case http.MethodPut, http.MethodPatch:
		var req auth.UpdateKeyRequest
		if err := readJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request payload: "+err.Error())
			return
		}
		updated, err := s.tokens.Update(id, req)
		if err != nil {
			if errors.Is(err, auth.ErrTokenNotFound) {
				writeError(w, http.StatusNotFound, err.Error())
				return
			}
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.logAudit(auth.AuditEntry{
			Channel:    "admin",
			TokenID:    id,
			ClientIP:   extractClientIP(r),
			Action:     "admin.api_key.update",
			Outcome:    "allow",
			HTTPStatus: http.StatusOK,
		})
		writeJSON(w, http.StatusOK, map[string]any{"key": updated})

	case http.MethodDelete:
		if !s.tokens.Delete(id) {
			writeError(w, http.StatusNotFound, "api key not found")
			return
		}
		if s.rateLimiter != nil {
			s.rateLimiter.Reset(id)
		}
		s.logAudit(auth.AuditEntry{
			Channel:    "admin",
			TokenID:    id,
			ClientIP:   extractClientIP(r),
			Action:     "admin.api_key.delete",
			Outcome:    "allow",
			HTTPStatus: http.StatusOK,
		})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) handleAdminAudit(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdminSession(w, r) {
		return
	}
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if s.audit == nil {
		writeJSON(w, http.StatusOK, map[string]any{"entries": []auth.AuditEntry{}, "count": 0})
		return
	}

	q := auth.AuditQuery{
		TokenID: strings.TrimSpace(r.URL.Query().Get("tokenId")),
		VaultID: strings.TrimSpace(r.URL.Query().Get("vaultId")),
		Action:  strings.TrimSpace(r.URL.Query().Get("action")),
		Outcome: strings.TrimSpace(r.URL.Query().Get("outcome")),
		Channel: strings.TrimSpace(r.URL.Query().Get("channel")),
	}
	if lim, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && lim > 0 {
		q.Limit = lim
	}
	if sinceStr := strings.TrimSpace(r.URL.Query().Get("since")); sinceStr != "" {
		if t, err := time.Parse(time.RFC3339, sinceStr); err == nil {
			q.Since = &t
		}
	}
	if untilStr := strings.TrimSpace(r.URL.Query().Get("until")); untilStr != "" {
		if t, err := time.Parse(time.RFC3339, untilStr); err == nil {
			q.Until = &t
		}
	}

	entries, err := s.audit.Query(q)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to query audit log: "+err.Error())
		return
	}
	if entries == nil {
		entries = []auth.AuditEntry{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"entries": entries,
		"count":   len(entries),
	})
}

func (s *Server) logAudit(entry auth.AuditEntry) {
	if s.audit != nil {
		_ = s.audit.Log(entry)
	}
}
