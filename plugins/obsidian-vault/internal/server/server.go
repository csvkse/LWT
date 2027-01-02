package server

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	obsidianvault "lwt/obsidian-vault"
	"lwt/obsidian-vault/internal/auth"
	"lwt/obsidian-vault/internal/binding"
	"lwt/obsidian-vault/internal/mcp"
	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
	"lwt/obsidian-vault/internal/service"
)

type Server struct {
	svc         *service.VaultService
	bindings    *binding.Registry
	tokens      *auth.TokenStore
	authorizer  *auth.Authorizer
	rateLimiter *auth.RateLimiter
	audit       *auth.AuditLogger
	mcp         *mcp.Handler
	mux         *http.ServeMux
}

func New(svc *service.VaultService) *Server {
	return NewWithAuth(svc, nil, auth.NewAuthorizer(), auth.NewRateLimiter(), nil)
}

// NewWithAuth 创建接入外部 API Key 认证、RBAC 授权、限流与审计能力的完整 HTTP 服务器。
func NewWithAuth(
	svc *service.VaultService,
	tokens *auth.TokenStore,
	authorizer *auth.Authorizer,
	rateLimiter *auth.RateLimiter,
	audit *auth.AuditLogger,
) *Server {
	if authorizer == nil {
		authorizer = auth.NewAuthorizer()
	}
	if rateLimiter == nil {
		rateLimiter = auth.NewRateLimiter()
	}
	var bindReg *binding.Registry
	if svc != nil && svc.StateDir() != "" {
		bindReg, _ = binding.NewRegistry(svc.StateDir(), svc)
	}
	s := &Server{
		svc:         svc,
		bindings:    bindReg,
		tokens:      tokens,
		authorizer:  authorizer,
		rateLimiter: rateLimiter,
		audit:       audit,
		mcp:         mcp.NewHandlerWithAuth(svc, tokens, authorizer, rateLimiter, audit),
		mux:         http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 对大型 JSON 响应启用 gzip 压缩（tree 等大库响应可缩小 10x+；跳过 SSE 流与媒体流）
	if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") &&
		strings.HasPrefix(r.URL.Path, "/api/") &&
		r.URL.Path != "/api/v1/events" &&
		r.URL.Path != "/api/v1/asset" {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Add("Vary", "Accept-Encoding")
		gz := gzip.NewWriter(w)
		defer gz.Close()
		s.mux.ServeHTTP(&gzipResponseWriter{ResponseWriter: w, gz: gz}, r)
		return
	}
	s.mux.ServeHTTP(w, r)
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gz *gzip.Writer
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) { return g.gz.Write(p) }

func (s *Server) routes() {
	s.mux.HandleFunc("/health", s.handleHealth)
	s.mux.Handle("/mcp", s.mcp)

	// 管理员密钥与审计接口（仅允许管理员控制台会话访问，显式拒绝外部 Bearer Token）
	s.mux.HandleFunc("/api/v1/api-keys/presets", s.handleAdminApiKeyPresets)
	s.mux.HandleFunc("/api/v1/api-keys", s.handleAdminApiKeys)
	s.mux.HandleFunc("/api/v1/api-keys/", s.handleAdminApiKeyItem)
	s.mux.HandleFunc("/api/v1/audit", s.handleAdminAudit)

	// 外部知识库 CRUD REST API（Bearer lwt_obs_* 认证 + 细粒度 RBAC + 限流 + 审计）
	s.mux.HandleFunc("/api/ext/v1/", s.handleExtV1)
	s.mux.HandleFunc("/api/ext/v1", s.handleExtV1)

	s.mux.HandleFunc("/api/v1/fs/browse", s.handleBrowse)
	s.mux.HandleFunc("/api/v1/settings", s.handleSettings)
	s.mux.HandleFunc("/api/v1/preferences", s.handlePreferences)
	s.mux.HandleFunc("/api/v1/preferences/reset", s.handlePreferencesReset)
	s.mux.HandleFunc("/api/v1/vaults", s.handleVaults)
	s.mux.HandleFunc("/api/v1/vaults/", s.handleVaultItem)
	s.mux.HandleFunc("/api/v1/bindings", s.handleBindings)
	s.mux.HandleFunc("/api/v1/bindings/", s.handleBindingItem)
	s.mux.HandleFunc("/api/v1/tree", s.handleTree)
	s.mux.HandleFunc("/api/v1/folder-overview", s.handleFolderOverview)
	s.mux.HandleFunc("/api/v1/folder", s.handleCreateFolder)
	s.mux.HandleFunc("/api/v1/folder/sync-toc", s.handleSyncToc)
	s.mux.HandleFunc("/api/v1/note", s.handleNote)
	s.mux.HandleFunc("/api/v1/note/move", s.handleMove)
	s.mux.HandleFunc("/api/v1/search", s.handleSearch)
	s.mux.HandleFunc("/api/v1/links", s.handleLinks)
	s.mux.HandleFunc("/api/v1/graph", s.handleGraph)
	s.mux.HandleFunc("/api/v1/tasks", s.handleTasks)
	s.mux.HandleFunc("/api/v1/canvas", s.handleCanvas)
	s.mux.HandleFunc("/api/v1/tags", s.handleTags)
	s.mux.HandleFunc("/api/v1/bookmarks", s.handleBookmarks)
	s.mux.HandleFunc("/api/v1/wikilinks", s.handleWikilinks)
	s.mux.HandleFunc("/api/v1/asset", s.handleAsset)
	s.mux.HandleFunc("/api/v1/trash", s.handleTrash)
	s.mux.HandleFunc("/api/v1/trash/restore", s.handleTrashRestore)
	s.mux.HandleFunc("/api/v1/events", s.handleEvents)

	uiFS, err := fs.Sub(obsidianvault.UIAssets, "ui")
	if err == nil {
		fileServer := http.FileServer(http.FS(uiFS))
		s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/api/") {
				writeError(w, http.StatusNotFound, "API route not found")
				return
			}
			// 静态资源缓存控制（index.html 禁用强缓存确保热更新即时生效）
			if r.URL.Path == "/" || strings.HasSuffix(r.URL.Path, ".html") {
				w.Header().Set("Cache-Control", "no-store")
			}
			fileServer.ServeHTTP(w, r)
		})
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	vaults := s.svc.ListVaults()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"service":    "obsidian-vault",
		"version":    "0.1.0",
		"vaultCount": len(vaults),
	})
}

func (s *Server) handleBrowse(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	res, err := s.svc.BrowseDirectories(r.URL.Query().Get("path"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.svc.GetSettings())
	case http.MethodPut, http.MethodPost:
		var next model.AppSettings
		if err := readJSON(r, &next); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if err := s.svc.SaveSettings(next); err != nil {
			writeDomainError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, s.svc.GetSettings())
	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) handlePreferences(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.svc.GetPreferences())
	case http.MethodPut, http.MethodPost, http.MethodPatch:
		defer r.Body.Close()
		var patch map[string]any
		dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 128*1024))
		if err := dec.Decode(&patch); err != nil {
			writeError(w, http.StatusBadRequest, "invalid preferences payload: "+err.Error())
			return
		}
		next, err := s.svc.PatchPreferences(patch)
		if err != nil {
			writeDomainError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, next)
	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) handlePreferencesReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	next, err := s.svc.ResetPreferences()
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, next)
}

func (s *Server) handleVaults(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"vaults": s.svc.ListVaults()})
	case http.MethodPost:
		var req struct {
			Name            string   `json:"name"`
			RootPath        string   `json:"rootPath"`
			ReadOnly        bool     `json:"readOnly"`
			FolderNoteOrder []string `json:"folderNoteOrder"`
		}
		if err := readJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		v, err := s.svc.RegisterVault(req.Name, req.RootPath, req.ReadOnly, req.FolderNoteOrder)
		if err != nil {
			writeDomainError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, v)
	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) handleVaultItem(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/vaults/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	if id == "" {
		writeError(w, http.StatusBadRequest, "missing vault id")
		return
	}
	if len(parts) == 2 && parts[1] == "reindex" && r.Method == http.MethodPost {
		if err := s.svc.ReindexVault(id); err != nil {
			writeDomainError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if len(parts) == 1 && r.Method == http.MethodDelete {
		if !s.svc.RemoveVault(id) {
			writeError(w, http.StatusNotFound, "vault not found")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	writeError(w, http.StatusNotFound, "not found")
}

func (s *Server) handleTree(w http.ResponseWriter, r *http.Request) {
	vaultID := r.URL.Query().Get("vault")
	hideBound := r.URL.Query().Get("hideFolderNotes") != "false"
	tree, err := s.svc.GetTree(vaultID, hideBound)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tree": tree})
}

func (s *Server) handleFolderOverview(w http.ResponseWriter, r *http.Request) {
	ov, err := s.svc.GetFolderOverview(r.URL.Query().Get("vault"), r.URL.Query().Get("path"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, ov)
}

func (s *Server) handleCreateFolder(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		Vault          string `json:"vault"`
		Path           string `json:"path"`
		WithFolderNote bool   `json:"withFolderNote"`
	}
	if err := readJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	norm, err := s.svc.CreateFolder(req.Vault, req.Path, req.WithFolderNote)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "path": norm})
}

func (s *Server) handleSyncToc(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		Vault string `json:"vault"`
		Path  string `json:"path"`
	}
	if err := readJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	note, err := s.svc.SyncFolderToc(req.Vault, req.Path)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, note)
}

func (s *Server) handleNote(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		note, err := s.svc.GetNote(r.URL.Query().Get("vault"), r.URL.Query().Get("path"))
		if err != nil {
			writeDomainError(w, err)
			return
		}
		w.Header().Set("ETag", `"`+note.ETag+`"`)
		if r.URL.Query().Get("raw") == "1" {
			w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(note.Raw))
			return
		}
		writeJSON(w, http.StatusOK, note)

	case http.MethodPost:
		var req struct {
			Vault   string `json:"vault"`
			Path    string `json:"path"`
			Content string `json:"content"`
		}
		if err := readJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		note, err := s.svc.CreateNote(req.Vault, req.Path, req.Content)
		if err != nil {
			writeDomainError(w, err)
			return
		}
		w.Header().Set("ETag", `"`+note.ETag+`"`)
		writeJSON(w, http.StatusCreated, note)

	case http.MethodPut:
		var req struct {
			Vault        string `json:"vault"`
			Path         string `json:"path"`
			Content      string `json:"content"`
			ExpectedETag string `json:"expectedEtag"`
		}
		if err := readJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		expected := req.ExpectedETag
		if hdr := r.Header.Get("If-Match"); hdr != "" {
			expected = hdr
		}
		note, err := s.svc.SaveNote(req.Vault, req.Path, req.Content, expected)
		if err != nil {
			var ce *model.ConflictError
			if errors.As(err, &ce) {
				writeJSON(w, http.StatusConflict, ce)
				return
			}
			writeDomainError(w, err)
			return
		}
		w.Header().Set("ETag", `"`+note.ETag+`"`)
		writeJSON(w, http.StatusOK, note)

	case http.MethodDelete:
		permanent := r.URL.Query().Get("permanent") == "true"
		trashPath, err := s.svc.DeleteNote(r.URL.Query().Get("vault"), r.URL.Query().Get("path"), permanent)
		if err != nil {
			writeDomainError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "trashPath": trashPath})

	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (s *Server) handleMove(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		Vault string `json:"vault"`
		From  string `json:"from"`
		To    string `json:"to"`
	}
	if err := readJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	dst, err := s.svc.MoveEntry(req.Vault, req.From, req.To)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": dst})
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	res, total, err := s.svc.SearchWithTotal(r.URL.Query().Get("vault"), r.URL.Query().Get("q"), r.URL.Query().Get("tag"), limit)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": res, "total": total})
}

func (s *Server) handleLinks(w http.ResponseWriter, r *http.Request) {
	res, err := s.svc.GetLinks(r.URL.Query().Get("vault"), r.URL.Query().Get("path"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleGraph(w http.ResponseWriter, r *http.Request) {
	depth, _ := strconv.Atoi(r.URL.Query().Get("depth"))
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	res, err := s.svc.GetGraph(r.URL.Query().Get("vault"), r.URL.Query().Get("center"), depth, limit)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleTasks(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	items, openTotal, doneTotal, err := s.svc.GetTasks(
		r.URL.Query().Get("vault"),
		r.URL.Query().Get("status"),
		r.URL.Query().Get("q"),
		limit,
	)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if items == nil {
		items = []model.TaskItem{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":     items,
		"openTotal": openTotal,
		"doneTotal": doneTotal,
	})
}

func (s *Server) handleCanvas(w http.ResponseWriter, r *http.Request) {
	raw, err := s.svc.ReadCanvas(r.URL.Query().Get("vault"), r.URL.Query().Get("path"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (s *Server) handleTags(w http.ResponseWriter, r *http.Request) {
	res, err := s.svc.GetTags(r.URL.Query().Get("vault"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tags": res})
}

func (s *Server) handleBookmarks(w http.ResponseWriter, r *http.Request) {
	res, err := s.svc.GetBookmarks(r.URL.Query().Get("vault"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": res})
}

func (s *Server) handleWikilinks(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	res, err := s.svc.SearchWikilinks(r.URL.Query().Get("vault"), r.URL.Query().Get("q"), limit)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": res})
}

func (s *Server) handleAsset(w http.ResponseWriter, r *http.Request) {
	allowResolve := r.URL.Query().Get("resolve") == "1"
	abs, norm, err := s.svc.ResolveAssetAbsSmart(
		r.URL.Query().Get("vault"),
		r.URL.Query().Get("path"),
		r.URL.Query().Get("source"),
		allowResolve,
	)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	mime, forceDownload := security.SafeAssetContentType(filepath.Base(norm))
	w.Header().Set("Content-Type", mime)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if forceDownload {
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filepath.Base(norm)))
	}
	w.Header().Set("Cache-Control", "private, max-age=300")
	f, err := os.Open(abs)
	if err != nil {
		writeError(w, http.StatusNotFound, "asset not found")
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		writeError(w, http.StatusNotFound, "asset not found")
		return
	}
	http.ServeContent(w, r, filepath.Base(norm), fi.ModTime(), f)
}

func (s *Server) handleTrash(w http.ResponseWriter, r *http.Request) {
	items, err := s.svc.ListTrash(r.URL.Query().Get("vault"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleTrashRestore(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		Vault        string `json:"vault"`
		Name         string `json:"name"`
		TargetFolder string `json:"targetFolder"`
	}
	if err := readJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	restored, err := s.svc.RestoreTrash(req.Vault, req.Name, req.TargetFolder)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": restored})
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	vaultID := r.URL.Query().Get("vault")
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch, unsub := s.svc.Subscribe(vaultID)
	defer unsub()

	_, _ = fmt.Fprintf(w, ": connected\n\n")
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			_, _ = fmt.Fprintf(w, ": ping\n\n")
			flusher.Flush()
		case ev := <-ch:
			data, _ := json.Marshal(ev)
			_, _ = fmt.Fprintf(w, "event: vault\ndata: %s\n\n", data)
			flusher.Flush()
		}
	}
}

func readJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 8*1024*1024))
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"ok": false, "error": msg})
}

func writeDomainError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, service.ErrVaultNotFound), errors.Is(err, service.ErrNoteNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, service.ErrAlreadyExists):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, security.ErrInvalidPath):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, security.ErrPathEscape), errors.Is(err, security.ErrObsidianProtected), errors.Is(err, security.ErrRestrictedRoot), errors.Is(err, service.ErrReadOnlyVault):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, service.ErrNotMarkdown):
		writeError(w, http.StatusUnsupportedMediaType, err.Error())
	default:
		writeError(w, http.StatusBadRequest, err.Error())
	}
}
