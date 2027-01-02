package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"lwt/obsidian-vault/internal/auth"
	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
	"lwt/obsidian-vault/internal/service"
)

type extCtx struct {
	reqID    string
	start    time.Time
	clientIP string
	rec      *auth.ApiKeyRecord
}

func (s *Server) handleExtV1(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	reqID := newRequestID()
	clientIP := extractClientIP(r)
	w.Header().Set("X-Request-Id", reqID)

	if s.tokens == nil || s.authorizer == nil {
		writeError(w, http.StatusServiceUnavailable, "external API authentication is not configured")
		return
	}

	// 1. 提取凭证（严禁 URL Query 传递 Token）
	rawToken, hasHeaderToken := extractBearerToken(r)
	if !hasHeaderToken {
		if r.URL.Query().Get("token") != "" || r.URL.Query().Get("api_key") != "" || r.URL.Query().Get("apiKey") != "" {
			s.logAudit(auth.AuditEntry{
				RequestID:  reqID,
				Channel:    auth.ChannelREST,
				ClientIP:   clientIP,
				Action:     "ext." + strings.ToLower(r.Method),
				Outcome:    "deny",
				Reason:     "query_token_forbidden",
				HTTPStatus: http.StatusUnauthorized,
				LatencyMs:  time.Since(start).Milliseconds(),
			})
			writeError(w, http.StatusUnauthorized, "API key must be provided via Authorization: Bearer or X-Obsidian-Api-Key header, not URL query")
			return
		}
		s.logAudit(auth.AuditEntry{
			RequestID:  reqID,
			Channel:    auth.ChannelREST,
			ClientIP:   clientIP,
			Action:     "ext." + strings.ToLower(r.Method),
			Outcome:    "deny",
			Reason:     "missing_token",
			HTTPStatus: http.StatusUnauthorized,
			LatencyMs:  time.Since(start).Milliseconds(),
		})
		writeError(w, http.StatusUnauthorized, "missing Bearer API key")
		return
	}

	// 2. 校验 Token 哈希、启用状态与有效期
	rec, err := s.tokens.Verify(rawToken)
	if err != nil {
		reason := err.Error()
		status := http.StatusUnauthorized
		s.logAudit(auth.AuditEntry{
			RequestID:  reqID,
			Channel:    auth.ChannelREST,
			TokenID:    rec.ID,
			ClientIP:   clientIP,
			Action:     "ext." + strings.ToLower(r.Method),
			Outcome:    "deny",
			Reason:     reason,
			HTTPStatus: status,
			LatencyMs:  time.Since(start).Milliseconds(),
		})
		writeError(w, status, reason)
		return
	}

	// 3. 滑动窗限流校验
	isWriteMethod := r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch || r.Method == http.MethodDelete
	if s.rateLimiter != nil {
		allowed, retryAfter := s.rateLimiter.Allow(rec.ID, rec.RateLimit, isWriteMethod)
		if !allowed {
			secs := int(retryAfter.Seconds())
			if secs < 1 {
				secs = 1
			}
			w.Header().Set("Retry-After", strconv.Itoa(secs))
			s.logAudit(auth.AuditEntry{
				RequestID:  reqID,
				Channel:    auth.ChannelREST,
				TokenID:    rec.ID,
				ClientIP:   clientIP,
				Action:     "ext." + strings.ToLower(r.Method),
				Outcome:    "deny",
				Reason:     "rate_limited",
				HTTPStatus: http.StatusTooManyRequests,
				LatencyMs:  time.Since(start).Milliseconds(),
			})
			writeError(w, http.StatusTooManyRequests, "rate limit exceeded")
			return
		}
	}

	ctx := &extCtx{
		reqID:    reqID,
		start:    start,
		clientIP: clientIP,
		rec:      &rec,
	}

	// 路由分发：/api/ext/v1/...
	rel := strings.TrimPrefix(r.URL.Path, "/api/ext/v1")
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" || rel == "vaults" {
		s.extHandleVaults(w, r, ctx)
		return
	}
	if !strings.HasPrefix(rel, "vaults/") {
		writeError(w, http.StatusNotFound, "external API route not found")
		return
	}

	afterVaults := strings.TrimPrefix(rel, "vaults/")
	slashIdx := strings.IndexByte(afterVaults, '/')
	if slashIdx < 0 {
		s.extHandleVaultDetail(w, r, ctx, afterVaults)
		return
	}

	vaultID := afterVaults[:slashIdx]
	subPath := afterVaults[slashIdx+1:]
	if vaultID == "" {
		writeError(w, http.StatusBadRequest, "missing vaultId")
		return
	}

	switch {
	case subPath == "reindex":
		s.extHandleVaultReindex(w, r, ctx, vaultID)
	case subPath == "tree":
		s.extHandleTree(w, r, ctx, vaultID)
	case subPath == "folders":
		s.extHandleFolders(w, r, ctx, vaultID)
	case subPath == "notes":
		s.extHandleNotesRoot(w, r, ctx, vaultID)
	case subPath == "notes/move":
		s.extHandleNotesMove(w, r, ctx, vaultID)
	case strings.HasPrefix(subPath, "notes/"):
		notePath, err := extractSafeNotePath(r, vaultID, strings.TrimPrefix(subPath, "notes/"))
		if err != nil {
			s.extAudit(ctx, "note.path", vaultID, "", "deny", err.Error(), http.StatusBadRequest, "", "")
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.extHandleNoteItem(w, r, ctx, vaultID, notePath)
	case subPath == "search":
		s.extHandleSearch(w, r, ctx, vaultID)
	case subPath == "tags":
		s.extHandleTags(w, r, ctx, vaultID)
	case subPath == "links":
		s.extHandleLinks(w, r, ctx, vaultID)
	case subPath == "graph":
		s.extHandleGraph(w, r, ctx, vaultID)
	case subPath == "trash":
		s.extHandleTrashList(w, r, ctx, vaultID)
	case subPath == "trash/restore":
		s.extHandleTrashRestore(w, r, ctx, vaultID)
	case subPath == "batch":
		s.extHandleBatch(w, r, ctx, vaultID)
	default:
		writeError(w, http.StatusNotFound, "external API route not found")
	}
}

func (s *Server) extAuthorize(w http.ResponseWriter, ctx *extCtx, action, capability, vaultID, relPath string, isWrite bool) (auth.AuthDecision, bool) {
	dec := s.authorizer.Authorize(ctx.rec, auth.AuthRequest{
		Channel:    auth.ChannelREST,
		ClientIP:   ctx.clientIP,
		Capability: capability,
		VaultID:    vaultID,
		Path:       relPath,
		IsWrite:    isWrite,
	})
	if !dec.Allowed {
		s.extAudit(ctx, action, vaultID, relPath, "deny", dec.Code+": "+dec.Reason, http.StatusForbidden, "", "")
		writeJSON(w, http.StatusForbidden, map[string]any{
			"ok":    false,
			"code":  dec.Code,
			"error": dec.Reason,
		})
		return dec, false
	}
	return dec, true
}

func (s *Server) extAudit(ctx *extCtx, action, vaultID, relPath, outcome, reason string, status int, etagBefore, etagAfter string) {
	s.logAudit(auth.AuditEntry{
		RequestID:  ctx.reqID,
		Channel:    auth.ChannelREST,
		TokenID:    ctx.rec.ID,
		ClientIP:   ctx.clientIP,
		Action:     action,
		VaultID:    vaultID,
		Path:       relPath,
		Outcome:    outcome,
		Reason:     reason,
		HTTPStatus: status,
		LatencyMs:  time.Since(ctx.start).Milliseconds(),
		ETagBefore: etagBefore,
		ETagAfter:  etagAfter,
	})
}

func (s *Server) extReadJSON(r *http.Request, ctx *extCtx, dst any) (int, error) {
	defer r.Body.Close()
	maxBytes := ctx.rec.RateLimit.MaxPayloadBytes
	if maxBytes <= 0 {
		maxBytes = 2 * 1024 * 1024
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return http.StatusBadRequest, err
	}
	if int64(len(raw)) > maxBytes {
		return http.StatusRequestEntityTooLarge, fmt.Errorf("request payload exceeds limit (%d bytes)", maxBytes)
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return http.StatusBadRequest, err
	}
	return http.StatusOK, nil
}

type extVaultView struct {
	ID                string    `json:"id"`
	Name              string    `json:"name"`
	RootPath          string    `json:"rootPath,omitempty"`
	ReadOnly          bool      `json:"readOnly"`
	NoteCount         int       `json:"noteCount"`
	FolderCount       int       `json:"folderCount"`
	LastIndexedAt     time.Time `json:"lastIndexedAt,omitempty"`
	Available         bool      `json:"available"`
	EffectivePrefixes []string  `json:"effectivePrefixes,omitempty"`
}

func (s *Server) toExtVaultView(v model.Vault, rec *auth.ApiKeyRecord) extVaultView {
	canManage := slices.Contains(rec.Capabilities, auth.CapVaultManage)
	allowed, _, roOverride := s.authorizer.VaultEffectivePrefixes(rec, v.ID)
	view := extVaultView{
		ID:                v.ID,
		Name:              v.Name,
		ReadOnly:          v.ReadOnly || roOverride,
		NoteCount:         v.NoteCount,
		FolderCount:       v.FolderCount,
		LastIndexedAt:     v.LastIndexedAt,
		Available:         v.Available,
		EffectivePrefixes: allowed,
	}
	if canManage {
		view.RootPath = v.RootPath
	}
	return view
}

func (s *Server) extHandleVaults(w http.ResponseWriter, r *http.Request, ctx *extCtx) {
	switch r.Method {
	case http.MethodGet:
		if _, ok := s.extAuthorize(w, ctx, "vault.list", auth.CapVaultRead, "", "", false); !ok {
			return
		}
		all := s.svc.ListVaults()
		out := make([]extVaultView, 0, len(all))
		for _, v := range all {
			if !s.authorizer.CanAccessVault(ctx.rec, v.ID) {
				continue
			}
			out = append(out, s.toExtVaultView(v, ctx.rec))
		}
		s.extAudit(ctx, "vault.list", "", "", "allow", "", http.StatusOK, "", "")
		writeJSON(w, http.StatusOK, map[string]any{"vaults": out})

	case http.MethodPost:
		if _, ok := s.extAuthorize(w, ctx, "vault.create", auth.CapVaultManage, "", "", true); !ok {
			return
		}
		var req struct {
			Name            string   `json:"name"`
			RootPath        string   `json:"rootPath"`
			ReadOnly        bool     `json:"readOnly"`
			FolderNoteOrder []string `json:"folderNoteOrder"`
		}
		if st, err := s.extReadJSON(r, ctx, &req); err != nil {
			s.extAudit(ctx, "vault.create", "", "", "error", err.Error(), st, "", "")
			writeError(w, st, err.Error())
			return
		}
		v, err := s.svc.RegisterVault(req.Name, req.RootPath, req.ReadOnly, req.FolderNoteOrder)
		if err != nil {
			s.extAudit(ctx, "vault.create", "", "", "error", err.Error(), http.StatusBadRequest, "", "")
			writeDomainError(w, err)
			return
		}
		s.extAudit(ctx, "vault.create", v.ID, "", "allow", "", http.StatusCreated, "", "")
		writeJSON(w, http.StatusCreated, s.toExtVaultView(v, ctx.rec))

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) extHandleVaultDetail(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	switch r.Method {
	case http.MethodGet:
		if _, ok := s.extAuthorize(w, ctx, "vault.get", auth.CapVaultRead, vaultID, "", false); !ok {
			return
		}
		v, err := s.svc.GetVault(vaultID)
		if err != nil {
			s.extAudit(ctx, "vault.get", vaultID, "", "error", err.Error(), http.StatusNotFound, "", "")
			writeDomainError(w, err)
			return
		}
		s.extAudit(ctx, "vault.get", vaultID, "", "allow", "", http.StatusOK, "", "")
		writeJSON(w, http.StatusOK, s.toExtVaultView(v, ctx.rec))

	case http.MethodDelete:
		if _, ok := s.extAuthorize(w, ctx, "vault.delete", auth.CapVaultManage, vaultID, "", true); !ok {
			return
		}
		if !s.svc.RemoveVault(vaultID) {
			s.extAudit(ctx, "vault.delete", vaultID, "", "error", "vault not found", http.StatusNotFound, "", "")
			writeError(w, http.StatusNotFound, "vault not found")
			return
		}
		s.extAudit(ctx, "vault.delete", vaultID, "", "allow", "", http.StatusOK, "", "")
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) extHandleVaultReindex(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if _, ok := s.extAuthorize(w, ctx, "vault.reindex", auth.CapVaultManage, vaultID, "", true); !ok {
		return
	}
	if err := s.svc.ReindexVault(vaultID); err != nil {
		s.extAudit(ctx, "vault.reindex", vaultID, "", "error", err.Error(), http.StatusNotFound, "", "")
		writeDomainError(w, err)
		return
	}
	s.extAudit(ctx, "vault.reindex", vaultID, "", "allow", "", http.StatusAccepted, "", "")
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "status": "reindexing"})
}

func (s *Server) extHandleTree(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if _, ok := s.extAuthorize(w, ctx, "vault.tree", auth.CapVaultRead, vaultID, "", false); !ok {
		return
	}

	prefix := strings.Trim(strings.ReplaceAll(strings.TrimSpace(r.URL.Query().Get("prefix")), "\\", "/"), "/")
	if prefix != "" {
		normPrefix, err := security.NormalizeRelPath(prefix)
		if err != nil {
			s.extAudit(ctx, "vault.tree", vaultID, prefix, "deny", err.Error(), http.StatusBadRequest, "", "")
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		prefix = normPrefix
	}
	depth := 10
	if d, err := strconv.Atoi(r.URL.Query().Get("depth")); err == nil && d > 0 {
		depth = d
	}
	if depth > 10 {
		depth = 10
	}
	includeFiles := r.URL.Query().Get("includeFiles") != "false"
	hideFolderNotes := r.URL.Query().Get("hideFolderNotes") != "false"

	tree, err := s.svc.GetTree(vaultID, hideFolderNotes)
	if err != nil {
		s.extAudit(ctx, "vault.tree", vaultID, prefix, "error", err.Error(), http.StatusNotFound, "", "")
		writeDomainError(w, err)
		return
	}

	filtered := filterTreeNodes(tree, prefix, depth, includeFiles, func(p string) bool {
		return s.authorizer.FilterPath(ctx.rec, vaultID, p)
	})
	s.extAudit(ctx, "vault.tree", vaultID, prefix, "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, map[string]any{"tree": filtered})
}

func (s *Server) extHandleFolders(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	switch r.Method {
	case http.MethodGet:
		folderPath := strings.TrimSpace(r.URL.Query().Get("path"))
		if _, ok := s.extAuthorize(w, ctx, "folder.get", auth.CapVaultRead, vaultID, folderPath, false); !ok {
			return
		}
		ov, err := s.svc.GetFolderOverview(vaultID, folderPath)
		if err != nil {
			s.extAudit(ctx, "folder.get", vaultID, folderPath, "error", err.Error(), http.StatusNotFound, "", "")
			writeDomainError(w, err)
			return
		}
		// 按授权范围裁剪子目录、子笔记与 FolderNote
		if ov.FolderNote != nil && !s.authorizer.FilterPath(ctx.rec, vaultID, ov.FolderNote.Path) {
			ov.FolderNote = nil
		}
		subfolders := make([]model.FolderChildCard, 0, len(ov.Subfolders))
		for _, sf := range ov.Subfolders {
			if s.authorizer.FilterPath(ctx.rec, vaultID, sf.Path) {
				subfolders = append(subfolders, sf)
			}
		}
		ov.Subfolders = subfolders
		notes := make([]model.NoteSummary, 0, len(ov.Notes))
		for _, n := range ov.Notes {
			if s.authorizer.FilterPath(ctx.rec, vaultID, n.Path) {
				notes = append(notes, n)
			}
		}
		ov.Notes = notes
		ov.TotalNotes = len(notes)
		s.extAudit(ctx, "folder.get", vaultID, folderPath, "allow", "", http.StatusOK, "", "")
		writeJSON(w, http.StatusOK, ov)

	case http.MethodPost:
		var req struct {
			Path           string `json:"path"`
			WithFolderNote bool   `json:"withFolderNote"`
		}
		if st, err := s.extReadJSON(r, ctx, &req); err != nil {
			s.extAudit(ctx, "folder.create", vaultID, "", "error", err.Error(), st, "", "")
			writeError(w, st, err.Error())
			return
		}
		if _, ok := s.extAuthorize(w, ctx, "folder.create", auth.CapNoteWrite, vaultID, req.Path, true); !ok {
			return
		}
		norm, err := s.svc.CreateFolder(vaultID, req.Path, req.WithFolderNote)
		if err != nil {
			s.extAudit(ctx, "folder.create", vaultID, req.Path, "error", err.Error(), http.StatusBadRequest, "", "")
			writeDomainError(w, err)
			return
		}
		s.extAudit(ctx, "folder.create", vaultID, norm, "allow", "", http.StatusCreated, "", "")
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "path": norm})

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) extHandleNotesRoot(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		Path        string         `json:"path"`
		Content     string         `json:"content"`
		Frontmatter map[string]any `json:"frontmatter,omitempty"`
		IfNotExists *bool          `json:"ifNotExists,omitempty"`
	}
	if st, err := s.extReadJSON(r, ctx, &req); err != nil {
		s.extAudit(ctx, "note.create", vaultID, "", "error", err.Error(), st, "", "")
		writeError(w, st, err.Error())
		return
	}
	if strings.TrimSpace(req.Path) == "" {
		writeError(w, http.StatusBadRequest, "path is required")
		return
	}
	dec, ok := s.extAuthorize(w, ctx, "note.create", auth.CapNoteWrite, vaultID, req.Path, true)
	if !ok {
		return
	}
	note, err := s.svc.CreateNoteWithFrontmatter(vaultID, dec.NormalizedPath, req.Content, req.Frontmatter)
	if err != nil {
		status := http.StatusBadRequest
		outcome := "error"
		if errors.Is(err, service.ErrAlreadyExists) {
			status = http.StatusConflict
			outcome = "conflict"
		}
		s.extAudit(ctx, "note.create", vaultID, dec.NormalizedPath, outcome, err.Error(), status, "", "")
		writeDomainError(w, err)
		return
	}
	w.Header().Set("ETag", `"`+note.ETag+`"`)
	s.extAudit(ctx, "note.create", vaultID, note.Path, "allow", "", http.StatusCreated, "", note.ETag)
	writeJSON(w, http.StatusCreated, sanitizeExtNote(note, false, func(p string) bool {
		return s.authorizer.FilterPath(ctx.rec, vaultID, p)
	}))
}

func (s *Server) extHandleNotesMove(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if st, err := s.extReadJSON(r, ctx, &req); err != nil {
		s.extAudit(ctx, "note.move", vaultID, "", "error", err.Error(), st, "", "")
		writeError(w, st, err.Error())
		return
	}
	if strings.TrimSpace(req.From) == "" || strings.TrimSpace(req.To) == "" {
		writeError(w, http.StatusBadRequest, "from and to are required")
		return
	}
	fromDec, ok := s.extAuthorize(w, ctx, "note.move", auth.CapNoteWrite, vaultID, req.From, true)
	if !ok {
		return
	}
	toDec, ok := s.extAuthorize(w, ctx, "note.move", auth.CapNoteWrite, vaultID, req.To, true)
	if !ok {
		return
	}
	dst, err := s.svc.MoveEntry(vaultID, fromDec.NormalizedPath, toDec.NormalizedPath)
	if err != nil {
		s.extAudit(ctx, "note.move", vaultID, fromDec.NormalizedPath+" -> "+toDec.NormalizedPath, "error", err.Error(), http.StatusBadRequest, "", "")
		writeDomainError(w, err)
		return
	}
	s.extAudit(ctx, "note.move", vaultID, fromDec.NormalizedPath+" -> "+dst, "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "from": fromDec.NormalizedPath, "path": dst})
}

func (s *Server) extHandleNoteItem(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID, notePath string) {
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		dec, ok := s.extAuthorize(w, ctx, "note.read", auth.CapNoteRead, vaultID, notePath, false)
		if !ok {
			return
		}
		note, err := s.svc.GetNote(vaultID, dec.NormalizedPath)
		if err != nil {
			s.extAudit(ctx, "note.read", vaultID, dec.NormalizedPath, "error", err.Error(), http.StatusNotFound, "", "")
			writeDomainError(w, err)
			return
		}
		etagVal := `"` + note.ETag + `"`
		w.Header().Set("ETag", etagVal)
		w.Header().Set("Last-Modified", note.ModifiedAt.UTC().Format(http.TimeFormat))
		if inm := strings.TrimSpace(r.Header.Get("If-None-Match")); inm != "" && etagMatches(inm, note.ETag) {
			s.extAudit(ctx, "note.read", vaultID, note.Path, "allow", "not_modified", http.StatusNotModified, note.ETag, note.ETag)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.FormatInt(note.SizeBytes, 10))
			s.extAudit(ctx, "note.head", vaultID, note.Path, "allow", "", http.StatusOK, note.ETag, note.ETag)
			w.WriteHeader(http.StatusOK)
			return
		}

		includeHTML := false
		if fields := strings.TrimSpace(r.URL.Query().Get("fields")); fields != "" {
			for _, f := range strings.Split(fields, ",") {
				if strings.EqualFold(strings.TrimSpace(f), "html") {
					includeHTML = true
					break
				}
			}
		}
		out := sanitizeExtNote(note, includeHTML, func(p string) bool {
			return s.authorizer.FilterPath(ctx.rec, vaultID, p)
		})
		s.extAudit(ctx, "note.read", vaultID, note.Path, "allow", "", http.StatusOK, note.ETag, note.ETag)
		writeJSON(w, http.StatusOK, out)

	case http.MethodPut:
		dec, ok := s.extAuthorize(w, ctx, "note.put", auth.CapNoteWrite, vaultID, notePath, true)
		if !ok {
			return
		}
		ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
		force := r.URL.Query().Get("force") == "true"
		if ifMatch == "" {
			if force {
				if _, ok := s.extAuthorize(w, ctx, "note.force_overwrite", auth.CapNoteForceOverwrite, vaultID, dec.NormalizedPath, true); !ok {
					return
				}
			} else {
				s.extAudit(ctx, "note.put", vaultID, dec.NormalizedPath, "deny", "missing_if_match", http.StatusPreconditionRequired, "", "")
				writeJSON(w, http.StatusPreconditionRequired, map[string]any{
					"ok":    false,
					"code":  "precondition_required",
					"error": "If-Match header is required for PUT updates",
				})
				return
			}
		}
		var req struct {
			Content string `json:"content"`
		}
		if st, err := s.extReadJSON(r, ctx, &req); err != nil {
			s.extAudit(ctx, "note.put", vaultID, dec.NormalizedPath, "error", err.Error(), st, "", "")
			writeError(w, st, err.Error())
			return
		}
		cleanMatch := cleanETagHeader(ifMatch)
		note, err := s.svc.SaveNote(vaultID, dec.NormalizedPath, req.Content, cleanMatch)
		if err != nil {
			var ce *model.ConflictError
			if errors.As(err, &ce) {
				s.extAudit(ctx, "note.put", vaultID, dec.NormalizedPath, "conflict", ce.Message, http.StatusPreconditionFailed, ce.CurrentETag, "")
				writeJSON(w, http.StatusPreconditionFailed, map[string]any{
					"ok":          false,
					"code":        "precondition_failed",
					"error":       ce.Message,
					"currentEtag": ce.CurrentETag,
				})
				return
			}
			s.extAudit(ctx, "note.put", vaultID, dec.NormalizedPath, "error", err.Error(), http.StatusBadRequest, "", "")
			writeDomainError(w, err)
			return
		}
		w.Header().Set("ETag", `"`+note.ETag+`"`)
		s.extAudit(ctx, "note.put", vaultID, note.Path, "allow", "", http.StatusOK, cleanMatch, note.ETag)
		writeJSON(w, http.StatusOK, sanitizeExtNote(note, false, func(p string) bool {
			return s.authorizer.FilterPath(ctx.rec, vaultID, p)
		}))

	case http.MethodPatch:
		dec, ok := s.extAuthorize(w, ctx, "note.patch", auth.CapNoteWrite, vaultID, notePath, true)
		if !ok {
			return
		}
		var op service.PatchNoteOp
		if st, err := s.extReadJSON(r, ctx, &op); err != nil {
			s.extAudit(ctx, "note.patch", vaultID, dec.NormalizedPath, "error", err.Error(), st, "", "")
			writeError(w, st, err.Error())
			return
		}
		if hdr := strings.TrimSpace(r.Header.Get("If-Match")); hdr != "" && op.ExpectedETag == "" {
			op.ExpectedETag = cleanETagHeader(hdr)
		}
		res, err := s.svc.PatchNote(vaultID, dec.NormalizedPath, op)
		if err != nil {
			var ce *model.ConflictError
			if errors.As(err, &ce) {
				s.extAudit(ctx, "note.patch", vaultID, dec.NormalizedPath, "conflict", ce.Message, http.StatusPreconditionFailed, ce.CurrentETag, "")
				writeJSON(w, http.StatusPreconditionFailed, map[string]any{
					"ok":          false,
					"code":        "precondition_failed",
					"error":       ce.Message,
					"currentEtag": ce.CurrentETag,
				})
				return
			}
			s.extAudit(ctx, "note.patch", vaultID, dec.NormalizedPath, "error", err.Error(), http.StatusBadRequest, "", "")
			writeDomainError(w, err)
			return
		}
		if !res.DryRun && res.ETagAfter != "" {
			w.Header().Set("ETag", `"`+res.ETagAfter+`"`)
		}
		s.extAudit(ctx, "note.patch", vaultID, res.Path, "allow", res.DiffSummary, http.StatusOK, res.ETagBefore, res.ETagAfter)
		writeJSON(w, http.StatusOK, res)

	case http.MethodDelete:
		permanent := r.URL.Query().Get("permanent") == "true"
		reqCap := auth.CapNoteDelete
		action := "note.delete"
		if permanent {
			reqCap = auth.CapNotePurge
			action = "note.purge"
		}
		dec, ok := s.extAuthorize(w, ctx, action, reqCap, vaultID, notePath, true)
		if !ok {
			return
		}
		ifMatch := cleanETagHeader(r.Header.Get("If-Match"))
		trashPath, err := s.svc.DeleteNoteWithETag(vaultID, dec.NormalizedPath, permanent, ifMatch)
		if err != nil {
			var ce *model.ConflictError
			if errors.As(err, &ce) {
				s.extAudit(ctx, action, vaultID, dec.NormalizedPath, "conflict", ce.Message, http.StatusPreconditionFailed, ce.CurrentETag, "")
				writeJSON(w, http.StatusPreconditionFailed, map[string]any{
					"ok":          false,
					"code":        "precondition_failed",
					"error":       ce.Message,
					"currentEtag": ce.CurrentETag,
				})
				return
			}
			s.extAudit(ctx, action, vaultID, dec.NormalizedPath, "error", err.Error(), http.StatusBadRequest, "", "")
			writeDomainError(w, err)
			return
		}
		s.extAudit(ctx, action, vaultID, dec.NormalizedPath, "allow", "", http.StatusOK, ifMatch, "")
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"permanent": permanent,
			"trashPath": trashPath,
		})

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) extHandleSearch(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if _, ok := s.extAuthorize(w, ctx, "note.search", auth.CapNoteSearch, vaultID, "", false); !ok {
		return
	}
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	offset, _ := strconv.Atoi(q.Get("offset"))
	fmFilter := make(map[string]string)
	for k, vals := range q {
		if strings.HasPrefix(k, "fm.") && len(vals) > 0 {
			fmKey := strings.TrimPrefix(k, "fm.")
			if fmKey != "" {
				fmFilter[fmKey] = vals[0]
			}
		}
	}
	results, total, err := s.svc.SearchFiltered(
		vaultID,
		q.Get("q"),
		q.Get("tag"),
		q.Get("prefix"),
		fmFilter,
		limit,
		offset,
		func(p string) bool {
			return s.authorizer.FilterPath(ctx.rec, vaultID, p)
		},
	)
	if err != nil {
		s.extAudit(ctx, "note.search", vaultID, "", "error", err.Error(), http.StatusNotFound, "", "")
		writeDomainError(w, err)
		return
	}
	s.extAudit(ctx, "note.search", vaultID, q.Get("prefix"), "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, map[string]any{
		"results": results,
		"total":   total,
	})
}

func (s *Server) extHandleTags(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if _, ok := s.extAuthorize(w, ctx, "note.tags", auth.CapNoteSearch, vaultID, "", false); !ok {
		return
	}
	prefix := r.URL.Query().Get("prefix")
	tags, err := s.svc.GetTagsFiltered(vaultID, prefix, func(p string) bool {
		return s.authorizer.FilterPath(ctx.rec, vaultID, p)
	})
	if err != nil {
		s.extAudit(ctx, "note.tags", vaultID, prefix, "error", err.Error(), http.StatusNotFound, "", "")
		writeDomainError(w, err)
		return
	}
	s.extAudit(ctx, "note.tags", vaultID, prefix, "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, map[string]any{"tags": tags})
}

func (s *Server) extHandleLinks(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	notePath := strings.TrimSpace(r.URL.Query().Get("path"))
	dec, ok := s.extAuthorize(w, ctx, "graph.links", auth.CapGraphRead, vaultID, notePath, false)
	if !ok {
		return
	}
	links, err := s.svc.GetLinks(vaultID, dec.NormalizedPath)
	if err != nil {
		s.extAudit(ctx, "graph.links", vaultID, dec.NormalizedPath, "error", err.Error(), http.StatusNotFound, "", "")
		writeDomainError(w, err)
		return
	}
	links.Outlinks = filterLinks(links.Outlinks, func(p string) bool {
		return s.authorizer.FilterPath(ctx.rec, vaultID, p)
	})
	links.Backlinks = filterLinks(links.Backlinks, func(p string) bool {
		return s.authorizer.FilterPath(ctx.rec, vaultID, p)
	})
	s.extAudit(ctx, "graph.links", vaultID, dec.NormalizedPath, "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, links)
}

func (s *Server) extHandleGraph(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	center := strings.TrimSpace(r.URL.Query().Get("center"))
	if _, ok := s.extAuthorize(w, ctx, "graph.query", auth.CapGraphRead, vaultID, center, false); !ok {
		return
	}
	depth, _ := strconv.Atoi(r.URL.Query().Get("depth"))
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	graph, err := s.svc.GetGraph(vaultID, center, depth, limit)
	if err != nil {
		s.extAudit(ctx, "graph.query", vaultID, center, "error", err.Error(), http.StatusNotFound, "", "")
		writeDomainError(w, err)
		return
	}
	graph = filterGraph(graph, func(p string) bool {
		return s.authorizer.FilterPath(ctx.rec, vaultID, p)
	})
	s.extAudit(ctx, "graph.query", vaultID, center, "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, graph)
}

func (s *Server) extHandleTrashList(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if _, ok := s.extAuthorize(w, ctx, "trash.list", auth.CapNoteDelete, vaultID, "", false); !ok {
		return
	}
	items, err := s.svc.ListTrash(vaultID)
	if err != nil {
		s.extAudit(ctx, "trash.list", vaultID, "", "error", err.Error(), http.StatusNotFound, "", "")
		writeDomainError(w, err)
		return
	}
	s.extAudit(ctx, "trash.list", vaultID, "", "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) extHandleTrashRestore(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		Name         string `json:"name"`
		TargetFolder string `json:"targetFolder"`
	}
	if st, err := s.extReadJSON(r, ctx, &req); err != nil {
		s.extAudit(ctx, "trash.restore", vaultID, "", "error", err.Error(), st, "", "")
		writeError(w, st, err.Error())
		return
	}
	if _, ok := s.extAuthorize(w, ctx, "trash.restore", auth.CapNoteWrite, vaultID, req.TargetFolder, true); !ok {
		return
	}
	restored, err := s.svc.RestoreTrash(vaultID, req.Name, req.TargetFolder)
	if err != nil {
		s.extAudit(ctx, "trash.restore", vaultID, req.TargetFolder, "error", err.Error(), http.StatusBadRequest, "", "")
		writeDomainError(w, err)
		return
	}
	s.extAudit(ctx, "trash.restore", vaultID, restored, "allow", "", http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": restored})
}

func (s *Server) extHandleBatch(w http.ResponseWriter, r *http.Request, ctx *extCtx, vaultID string) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if _, ok := s.extAuthorize(w, ctx, "batch.exec", auth.CapBatchExec, vaultID, "", false); !ok {
		return
	}
	var req struct {
		Operations []struct {
			Op          string              `json:"op"` // read | create | patch | delete
			Path        string              `json:"path"`
			Content     string              `json:"content,omitempty"`
			Frontmatter map[string]any      `json:"frontmatter,omitempty"`
			Patch       *service.PatchNoteOp `json:"patch,omitempty"`
			ExpectedETag string             `json:"expectedEtag,omitempty"`
		} `json:"operations"`
	}
	if st, err := s.extReadJSON(r, ctx, &req); err != nil {
		writeError(w, st, err.Error())
		return
	}
	if len(req.Operations) == 0 || len(req.Operations) > 50 {
		writeError(w, http.StatusBadRequest, "batch operations count must be between 1 and 50")
		return
	}

	results := make([]map[string]any, 0, len(req.Operations))
	for i, item := range req.Operations {
		opKind := strings.ToLower(strings.TrimSpace(item.Op))
		var reqCap string
		var isW bool
		switch opKind {
		case "read":
			reqCap, isW = auth.CapNoteRead, false
		case "create", "patch":
			reqCap, isW = auth.CapNoteWrite, true
		case "delete":
			reqCap, isW = auth.CapNoteDelete, true
		default:
			results = append(results, map[string]any{"index": i, "ok": false, "error": "unsupported batch op: " + item.Op})
			continue
		}
		dec := s.authorizer.Authorize(ctx.rec, auth.AuthRequest{
			Channel:    auth.ChannelREST,
			ClientIP:   ctx.clientIP,
			Capability: reqCap,
			VaultID:    vaultID,
			Path:       item.Path,
			IsWrite:    isW,
		})
		if !dec.Allowed {
			results = append(results, map[string]any{"index": i, "ok": false, "path": item.Path, "code": dec.Code, "error": dec.Reason})
			continue
		}

		switch opKind {
		case "read":
			note, err := s.svc.GetNote(vaultID, dec.NormalizedPath)
			if err != nil {
				results = append(results, map[string]any{"index": i, "ok": false, "path": dec.NormalizedPath, "error": err.Error()})
			} else {
				results = append(results, map[string]any{"index": i, "ok": true, "path": note.Path, "etag": note.ETag, "raw": note.Raw})
			}
		case "create":
			note, err := s.svc.CreateNoteWithFrontmatter(vaultID, dec.NormalizedPath, item.Content, item.Frontmatter)
			if err != nil {
				results = append(results, map[string]any{"index": i, "ok": false, "path": dec.NormalizedPath, "error": err.Error()})
			} else {
				results = append(results, map[string]any{"index": i, "ok": true, "path": note.Path, "etag": note.ETag})
			}
		case "patch":
			if item.Patch == nil {
				results = append(results, map[string]any{"index": i, "ok": false, "path": dec.NormalizedPath, "error": "missing patch payload"})
				continue
			}
			res, err := s.svc.PatchNote(vaultID, dec.NormalizedPath, *item.Patch)
			if err != nil {
				results = append(results, map[string]any{"index": i, "ok": false, "path": dec.NormalizedPath, "error": err.Error()})
			} else {
				results = append(results, map[string]any{"index": i, "ok": true, "path": res.Path, "etag": res.ETagAfter, "diffSummary": res.DiffSummary})
			}
		case "delete":
			trashPath, err := s.svc.DeleteNoteWithETag(vaultID, dec.NormalizedPath, false, item.ExpectedETag)
			if err != nil {
				results = append(results, map[string]any{"index": i, "ok": false, "path": dec.NormalizedPath, "error": err.Error()})
			} else {
				results = append(results, map[string]any{"index": i, "ok": true, "path": dec.NormalizedPath, "trashPath": trashPath})
			}
		}
	}

	s.extAudit(ctx, "batch.exec", vaultID, "", "allow", fmt.Sprintf("ops=%d", len(req.Operations)), http.StatusOK, "", "")
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

func extractBearerToken(r *http.Request) (string, bool) {
	if hdr := strings.TrimSpace(r.Header.Get("X-Obsidian-Api-Key")); hdr != "" {
		return hdr, true
	}
	authHdr := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authHdr) >= 7 && strings.EqualFold(authHdr[:7], "Bearer ") {
		tok := strings.TrimSpace(authHdr[7:])
		if tok != "" {
			return tok, true
		}
	}
	return "", false
}

func extractClientIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if idx := strings.IndexByte(xff, ','); idx >= 0 {
			xff = strings.TrimSpace(xff[:idx])
		}
		if xff != "" {
			return xff
		}
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	return r.RemoteAddr
}

func extractSafeNotePath(r *http.Request, vaultID, decodedFallback string) (string, error) {
	if r.URL.RawPath != "" {
		marker := "/api/ext/v1/vaults/" + vaultID + "/notes/"
		if idx := strings.Index(r.URL.RawPath, marker); idx >= 0 {
			rawSuffix := r.URL.RawPath[idx+len(marker):]
			if err := security.CheckEncodedTraversal(rawSuffix); err != nil {
				return "", err
			}
			if unesc, err := url.PathUnescape(rawSuffix); err == nil {
				return security.NormalizeRelPath(unesc)
			}
		}
	}
	return security.NormalizeRelPath(decodedFallback)
}

func cleanETagHeader(hdr string) string {
	s := strings.TrimSpace(hdr)
	s = strings.TrimPrefix(s, "W/")
	return strings.Trim(s, `"`)
}

func etagMatches(ifNoneMatch, curETag string) bool {
	for _, part := range strings.Split(ifNoneMatch, ",") {
		p := cleanETagHeader(part)
		if p == "*" || (p != "" && p == curETag) {
			return true
		}
	}
	return false
}

func sanitizeExtNote(note model.NoteDetail, includeHTML bool, allowPath func(string) bool) model.NoteDetail {
	if !includeHTML {
		note.HTML = ""
	}
	note.Outlinks = filterLinks(note.Outlinks, allowPath)
	note.Backlinks = filterLinks(note.Backlinks, allowPath)
	return note
}

func filterLinks(links []model.LinkItem, allowPath func(string) bool) []model.LinkItem {
	if allowPath == nil || len(links) == 0 {
		return links
	}
	out := make([]model.LinkItem, 0, len(links))
	for _, l := range links {
		if l.IsResolved && l.Resolved != "" && !allowPath(l.Resolved) {
			continue
		}
		out = append(out, l)
	}
	return out
}

func filterGraph(g model.GraphResponse, allowPath func(string) bool) model.GraphResponse {
	if allowPath == nil {
		return g
	}
	allowed := make(map[string]bool, len(g.Nodes))
	nodes := make([]model.GraphNode, 0, len(g.Nodes))
	for _, n := range g.Nodes {
		if allowPath(n.ID) {
			allowed[n.ID] = true
			nodes = append(nodes, n)
		}
	}
	edges := make([]model.GraphEdge, 0, len(g.Edges))
	for _, e := range g.Edges {
		if allowed[e.Source] && allowed[e.Target] {
			edges = append(edges, e)
		}
	}
	g.Nodes = nodes
	g.Edges = edges
	g.TotalAll = len(nodes)
	return g
}

func filterTreeNodes(nodes []*model.TreeNode, prefix string, maxDepth int, includeFiles bool, allowPath func(string) bool) []*model.TreeNode {
	var walk func(list []*model.TreeNode, curDepth int) []*model.TreeNode
	walk = func(list []*model.TreeNode, curDepth int) []*model.TreeNode {
		var out []*model.TreeNode
		for _, n := range list {
			if prefix != "" {
				// 保留 prefix 自身、prefix 的祖先目录（用于下钻）、以及 prefix 下的节点
				isAncestor := strings.HasPrefix(prefix, n.Path+"/")
				isMatch := n.Path == prefix || strings.HasPrefix(n.Path, prefix+"/")
				if !isAncestor && !isMatch {
					continue
				}
				if isAncestor && n.IsDir {
					children := walk(n.Children, curDepth)
					out = append(out, children...)
					continue
				}
			}

			if !n.IsDir {
				if !includeFiles {
					continue
				}
				if allowPath != nil && !allowPath(n.Path) {
					continue
				}
				cp := *n
				out = append(out, &cp)
				continue
			}

			// 目录节点：即使自身不在白名单，只要其子孙有授权节点就应保留路径可见
			var children []*model.TreeNode
			if curDepth < maxDepth {
				children = walk(n.Children, curDepth+1)
			}
			dirAllowed := allowPath == nil || allowPath(n.Path)
			if !dirAllowed && len(children) == 0 {
				continue
			}
			cp := *n
			cp.Children = children
			if cp.FolderNotePath != "" && allowPath != nil && !allowPath(cp.FolderNotePath) {
				cp.FolderNotePath = ""
				cp.FolderNoteKind = ""
			}
			out = append(out, &cp)
		}
		return out
	}
	res := walk(nodes, 1)
	if res == nil {
		return []*model.TreeNode{}
	}
	return res
}

func newRequestID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return "req_" + hex.EncodeToString(b)
}
