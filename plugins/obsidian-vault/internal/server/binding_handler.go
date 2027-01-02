package server

import (
	"errors"
	"io"
	"net/http"
	"strings"

	"lwt/obsidian-vault/internal/binding"
	"lwt/obsidian-vault/internal/security"
	"lwt/shared/lwtkit/obsidianbind"
)

// SetBindingRegistry attaches a custom binding.Registry to the HTTP server.
func (s *Server) SetBindingRegistry(reg *binding.Registry) {
	s.bindings = reg
}

// BindingRegistry returns the server's active binding.Registry.
func (s *Server) BindingRegistry() *binding.Registry {
	return s.bindings
}

func (s *Server) handleBindings(w http.ResponseWriter, r *http.Request) {
	if s.bindings == nil {
		writeError(w, http.StatusServiceUnavailable, "binding registry not initialized")
		return
	}

	switch r.Method {
	case http.MethodGet:
		sourcePlugin := strings.TrimSpace(r.URL.Query().Get("sourcePlugin"))
		list := s.bindings.List(sourcePlugin)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"bindings": list,
			"total":    len(list),
		})

	case http.MethodPost:
		var req obsidianbind.BindRequest
		if err := readJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid bind request: "+err.Error())
			return
		}
		if strings.TrimSpace(req.IdempotencyKey) == "" {
			if hdrKey := strings.TrimSpace(r.Header.Get("Idempotency-Key")); hdrKey != "" {
				req.IdempotencyKey = hdrKey
			}
		}
		resp, err := s.bindings.Bind(r.Context(), req)
		if err != nil {
			writeBindingError(w, err)
			return
		}
		status := http.StatusCreated
		if resp.IdempotentHit {
			status = http.StatusOK
		}
		writeJSON(w, status, resp)

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) handleBindingItem(w http.ResponseWriter, r *http.Request) {
	if s.bindings == nil {
		writeError(w, http.StatusServiceUnavailable, "binding registry not initialized")
		return
	}

	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/v1/bindings/"), "/")
	if rest == "" {
		writeError(w, http.StatusBadRequest, "missing binding id")
		return
	}
	parts := strings.Split(rest, "/")
	id := parts[0]

	// /api/v1/bindings/{id}
	if len(parts) == 1 {
		switch r.Method {
		case http.MethodGet:
			statusResp, err := s.bindings.GetStatus(id)
			if err != nil {
				writeBindingError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, statusResp)

		case http.MethodDelete:
			cleanupMode := strings.TrimSpace(r.URL.Query().Get("cleanupMode"))
			if err := s.bindings.Unbind(r.Context(), id, cleanupMode); err != nil {
				writeBindingError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})

		default:
			writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		}
		return
	}

	// /api/v1/bindings/{id}/{action}
	if len(parts) == 2 && r.Method == http.MethodPost {
		action := parts[1]
		switch action {
		case "sync":
			var req obsidianbind.SyncRequest
			if err := readJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
				writeError(w, http.StatusBadRequest, "invalid sync request: "+err.Error())
				return
			}
			req.BindingID = id
			res, err := s.bindings.Sync(r.Context(), id, req)
			if err != nil {
				writeBindingError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":     res.State != obsidianbind.StateError,
				"result": res,
			})
			return

		case "resolve":
			var req binding.ResolveRequest
			if err := readJSON(r, &req); err != nil {
				writeError(w, http.StatusBadRequest, "invalid resolve request: "+err.Error())
				return
			}
			res, err := s.bindings.Resolve(r.Context(), id, req)
			if err != nil {
				writeBindingError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":     res.State != obsidianbind.StateError,
				"result": res,
			})
			return
		}
	}

	writeError(w, http.StatusNotFound, "binding route not found")
}

func writeBindingError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, binding.ErrBindingNotFound), errors.Is(err, binding.ErrVaultNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, binding.ErrSubdirOverlap),
		errors.Is(err, binding.ErrIdempotencyConflict),
		errors.Is(err, binding.ErrIllegalTransition):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, binding.ErrVaultReadOnly),
		errors.Is(err, binding.ErrInvalidSymlinkSrc),
		errors.Is(err, security.ErrPathEscape),
		errors.Is(err, security.ErrRestrictedRoot),
		errors.Is(err, security.ErrSystemProtected):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, binding.ErrInvalidRequest),
		errors.Is(err, binding.ErrBiDirUnsupported),
		errors.Is(err, binding.ErrStrategyUnknown),
		errors.Is(err, binding.ErrInvalidCleanupMode),
		errors.Is(err, security.ErrInvalidPath):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}
