package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/download"
	"linuxwebtool.local/resource-hub/internal/integrations"
	"linuxwebtool.local/resource-hub/internal/processor"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/remote"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/security"
	"linuxwebtool.local/resource-hub/internal/storage"
)

type Server struct {
	store                 *storage.Store
	registry              *provider.Registry
	search                *search.Service
	engine                *download.Engine
	uiFS                  fs.FS
	mux                   *http.ServeMux
	obsidianBinding       *ObsidianBindingHandler
	allowHTTPForTest      bool
	allowPrivateIPForTest bool
}

// SetTestNetworkOverrides enables HTTP/private-IP overrides strictly for offline tests.
func (s *Server) SetTestNetworkOverrides(allowHTTP, allowPrivateIP bool) {
	s.allowHTTPForTest = allowHTTP
	s.allowPrivateIPForTest = allowPrivateIP
}

func NewServer(store *storage.Store, registry *provider.Registry, searchSvc *search.Service, engine *download.Engine, uiFS fs.FS) *Server {
	s := &Server{
		store:    store,
		registry: registry,
		search:   searchSvc,
		engine:   engine,
		uiFS:     uiFS,
		mux:      http.NewServeMux(),
	}
	s.registerRoutes()
	s.registerAgents()
	s.registerObsidianBindingRoutes()
	return s
}

func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		if !security.ValidateSameOrigin(r) {
			writeError(w, domain.ErrForbidden("CROSS_ORIGIN_FORBIDDEN", "拒绝跨站写操作请求"))
			return
		}
		s.mux.ServeHTTP(w, r)
	})
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("/health", s.handleHealth)
	s.mux.HandleFunc("/api/v1/types", s.handleTypes)
	s.mux.HandleFunc("/api/v1/revisions", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeMethodNotAllowed(w)
			return
		}
		id := r.URL.Query().Get("id")
		source, _, ok := provider.ParseResourceID(id)
		cfg, exists := s.registry.GetConfig(source)
		if !ok || !exists || !cfg.Enabled || !cfg.Builtin || (source != "gov-cn" && source != "federal-register" && source != "govuk") {
			writeError(w, domain.ErrForbidden("NOT_PUBLIC_CATALOG", "该来源未启用公开目录记录"))
			return
		}
		rows, err := s.store.Revisions(id)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"revisions": rows})
	})
	s.mux.HandleFunc("/api/v1/providers", s.handleProvidersRoot)
	s.mux.HandleFunc("/api/v1/providers/import", s.handleProvidersImport)
	s.mux.HandleFunc("/api/v1/providers/export", s.handleProvidersExport)
	s.mux.HandleFunc("/api/v1/providers/", s.handleProviderItem)
	s.mux.HandleFunc("/api/v1/references/resolve", s.handleReference)
	s.mux.HandleFunc("/api/v1/search", s.handleSearchCreate)
	s.mux.HandleFunc("/api/v1/search/", s.handleSearchItem)
	s.mux.HandleFunc("/api/v1/resources/", s.handleResourceItem)
	s.mux.HandleFunc("/api/v1/downloads", s.handleDownloadsRoot)
	s.mux.HandleFunc("/api/v1/downloads/batch", s.handleDownloadsBatch)
	s.mux.HandleFunc("/api/v1/downloads/", s.handleDownloadItem)
	s.mux.HandleFunc("/api/v1/files", s.handleFilesRoot)
	s.mux.HandleFunc("/api/v1/files/merge", s.handleFilesMerge)
	s.mux.HandleFunc("/api/v1/files/", s.handleFileItem)
	s.mux.HandleFunc("/api/v1/library/search", s.handleLibrarySearch)
	s.mux.HandleFunc("/api/v1/favorites", s.handleFavoritesRoot)
	s.mux.HandleFunc("/api/v1/favorites/", s.handleFavoriteItem)
	s.mux.HandleFunc("/api/v1/history", s.handleHistory)
	s.mux.HandleFunc("/api/v1/settings", s.handleSettings)
	s.mux.HandleFunc("/api/v1/aria2/test", s.handleAria2Test)
	s.mux.HandleFunc("/api/v1/integrations/capabilities", s.handleIntegrationsCapabilities)
	s.mux.HandleFunc("/api/v1/integrations/export", s.handleIntegrationsExport)
	s.mux.HandleFunc("/api/v1/integrations/mcp", s.handleIntegrationsMCP)

	if s.uiFS != nil {
		sub, err := fs.Sub(s.uiFS, "ui")
		if err == nil {
			s.mux.Handle("/", http.FileServer(http.FS(sub)))
		}
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":         "ok",
		"service":        "resource-hub",
		"version":        "0.3.2",
		"storageBackend": s.store.StorageBackend(),
		"schemaVersion":  s.store.SchemaVersion(),
		"providers":      len(s.registry.ListInfo()),
		"tasks":          len(s.store.ListTasks()),
		"files":          len(s.store.ListFiles()),
		"time":           time.Now().UTC(),
	})
}

func (s *Server) handleTypes(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var def domain.ResourceType
		if err := decodeStrictJSON(http.MaxBytesReader(w, r.Body, 65536), &def); err != nil {
			writeError(w, err)
			return
		}
		if err := s.store.RegisterType(def); err != nil {
			writeError(w, err)
			return
		}
	} else if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	types, err := s.store.ResourceTypes()
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"types": types})
}

func (s *Server) handleProvidersRoot(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"providers": s.registry.ListInfo(),
		})
	case http.MethodPost:
		var cfg domain.SourceConfig
		if err := decodeStrictJSON(r.Body, &cfg); err != nil {
			writeError(w, err)
			return
		}
		info, err := s.registry.UpsertConfig(r.Context(), cfg, false, false)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, info)
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleProvidersImport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req struct {
		Config    domain.SourceConfig `json:"config"`
		Overwrite bool                `json:"overwrite"`
		TestFirst bool                `json:"testFirst"`
	}
	if err := decodeStrictJSON(r.Body, &req); err != nil {
		writeError(w, err)
		return
	}
	info, err := s.registry.UpsertConfig(r.Context(), req.Config, req.Overwrite, req.TestFirst)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"imported": info,
	})
}

func (s *Server) handleProvidersExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"schemaVersion": provider.SupportedSchemaVersion,
		"providers":     s.registry.ExportConfigs(),
	})
}

func (s *Server) handleProviderItem(w http.ResponseWriter, r *http.Request) {
	tail := strings.TrimPrefix(r.URL.Path, "/api/v1/providers/")
	parts := strings.Split(strings.Trim(tail, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeError(w, domain.ErrBadRequest("MISSING_PROVIDER_ID", "缺少来源 ID"))
		return
	}
	id := parts[0]

	if len(parts) == 2 {
		switch parts[1] {
		case "rollback":
			if r.Method != http.MethodPost {
				writeMethodNotAllowed(w)
				return
			}
			info, err := s.registry.Rollback(r.Context(), id)
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, info)
			return
		case "test":
			if r.Method != http.MethodPost {
				writeMethodNotAllowed(w)
				return
			}
			prov, ok := s.registry.Get(id)
			if !ok {
				writeError(w, domain.ErrNotFound("SOURCE_NOT_FOUND", "来源不存在"))
				return
			}
			hc := prov.HealthCheck(r.Context())
			_ = s.store.SaveHealthMeta(id, hc)
			writeJSON(w, http.StatusOK, hc)
			return
		case "sync":
			if r.Method != http.MethodPost {
				writeMethodNotAllowed(w)
				return
			}
			prov, ok := s.registry.Get(id)
			if !ok {
				writeError(w, domain.ErrNotFound("SOURCE_NOT_FOUND", "来源不存在"))
				return
			}
			syncer, ok := prov.(provider.Syncer)
			if !ok {
				writeError(w, domain.ErrBadRequest("SYNC_UNSUPPORTED", "该来源无需索引同步"))
				return
			}
			res, err := syncer.Sync(r.Context())
			if err != nil {
				writeError(w, err)
				return
			}
			_ = s.store.SaveSyncMeta(res)
			writeJSON(w, http.StatusOK, res)
			return
		case "index-status":
			if r.Method != http.MethodGet {
				writeMethodNotAllowed(w)
				return
			}
			prov, ok := s.registry.Get(id)
			if !ok {
				writeError(w, domain.ErrNotFound("SOURCE_NOT_FOUND", "来源不存在"))
				return
			}
			ctrl, ok := prov.(provider.FullIndexController)
			if !ok {
				writeJSON(w, http.StatusOK, domain.FullIndexStatus{
					ProviderID: id,
					Supported:  false,
					State:      "idle",
				})
				return
			}
			writeJSON(w, http.StatusOK, ctrl.FullIndexStatus())
			return
		case "full-index":
			if r.Method != http.MethodPost {
				writeMethodNotAllowed(w)
				return
			}
			prov, ok := s.registry.Get(id)
			if !ok {
				writeError(w, domain.ErrNotFound("SOURCE_NOT_FOUND", "来源不存在"))
				return
			}
			ctrl, ok := prov.(provider.FullIndexController)
			if !ok {
				writeError(w, domain.ErrBadRequest("FULL_INDEX_UNSUPPORTED", "该来源不支持全量分片索引"))
				return
			}
			var req struct {
				Action string `json:"action"` // start, pause, enable, disable
			}
			if err := decodeStrictJSON(r.Body, &req); err != nil {
				writeError(w, err)
				return
			}
			switch strings.ToLower(strings.TrimSpace(req.Action)) {
			case "", "start":
				st, err := ctrl.StartFullIndex()
				if err != nil {
					writeError(w, err)
					return
				}
				writeJSON(w, http.StatusAccepted, st)
			case "pause":
				writeJSON(w, http.StatusOK, ctrl.PauseFullIndex())
			case "enable":
				st, err := ctrl.SetFullIndexEnabled(true)
				if err != nil {
					writeError(w, err)
					return
				}
				writeJSON(w, http.StatusOK, st)
			case "disable":
				st, err := ctrl.SetFullIndexEnabled(false)
				if err != nil {
					writeError(w, err)
					return
				}
				writeJSON(w, http.StatusOK, st)
			default:
				writeError(w, domain.ErrBadRequest("INVALID_ACTION", "不支持的全量索引操作（支持: start, pause, enable, disable）"))
			}
			return
		}
	}

	switch r.Method {
	case http.MethodGet:
		cfg, ok := s.registry.GetConfig(id)
		if !ok {
			writeError(w, domain.ErrNotFound("SOURCE_NOT_FOUND", "来源不存在"))
			return
		}
		writeJSON(w, http.StatusOK, provider.StripCredentialsForExport(cfg))
	case http.MethodPut:
		var cfg domain.SourceConfig
		if err := decodeStrictJSON(r.Body, &cfg); err != nil {
			writeError(w, err)
			return
		}
		cfg.ID = id
		info, err := s.registry.UpsertConfig(r.Context(), cfg, true, false)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, info)
	case http.MethodDelete:
		if err := s.registry.DeleteConfig(id); err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleSearchCreate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var q domain.SearchQuery
	if err := decodeStrictJSON(r.Body, &q); err != nil {
		writeError(w, err)
		return
	}
	sess, err := s.search.StartSearch(r.Context(), q)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, sess)
}

func (s *Server) handleSearchItem(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/v1/search/")
	id = strings.Trim(id, "/")
	if id == "" {
		writeError(w, domain.ErrBadRequest("MISSING_SEARCH_ID", "缺少搜索会话 ID"))
		return
	}
	switch r.Method {
	case http.MethodGet:
		sess, err := s.search.GetSession(id)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, sess)
	case http.MethodDelete:
		sess, err := s.search.CancelSession(id)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, sess)
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleResourceItem(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	// Use EscapedPath so URL-encoded slashes inside externalId remain intact.
	escapedTail := strings.TrimPrefix(r.URL.EscapedPath(), "/api/v1/resources/")
	isPreview := false
	if strings.HasSuffix(escapedTail, "/preview") {
		isPreview = true
		escapedTail = strings.TrimSuffix(escapedTail, "/preview")
	}
	resourceID, err := url.PathUnescape(strings.Trim(escapedTail, "/"))
	if isPreview && escapedTail == "by-id" {
		resourceID = r.URL.Query().Get("id")
	}
	if err != nil || resourceID == "" {
		writeError(w, domain.ErrBadRequest("INVALID_RESOURCE_ID", "资源 ID 非法"))
		return
	}
	if isPreview {
		formatID := r.URL.Query().Get("formatId")
		prev, err := s.search.Preview(r.Context(), resourceID, formatID)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, prev)
		return
	}
	res, err := s.search.Detail(r.Context(), resourceID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleDownloadsRoot(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"tasks": s.store.ListTasks(),
		})
	case http.MethodPost:
		var req download.EnqueueRequest
		if err := decodeStrictJSON(r.Body, &req); err != nil {
			writeError(w, err)
			return
		}
		task, created, err := s.engine.Enqueue(r.Context(), req)
		if err != nil {
			writeError(w, err)
			return
		}
		status := http.StatusAccepted
		if !created {
			status = http.StatusOK
		}
		writeJSON(w, status, map[string]any{
			"task":    task,
			"created": created,
		})
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleDownloadsBatch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req struct {
		Items []download.EnqueueRequest `json:"items"`
	}
	if err := decodeStrictJSON(r.Body, &req); err != nil {
		writeError(w, err)
		return
	}
	if len(req.Items) == 0 || len(req.Items) > 50 {
		writeError(w, domain.ErrBadRequest("INVALID_BATCH_SIZE", "批量入队数量须在 1 到 50 之间"))
		return
	}
	type itemRes struct {
		ResourceID string               `json:"resourceId"`
		Task       *domain.DownloadTask `json:"task,omitempty"`
		Created    bool                 `json:"created,omitempty"`
		Error      *domain.AppError     `json:"error,omitempty"`
	}
	out := make([]itemRes, 0, len(req.Items))
	for _, it := range req.Items {
		t, created, err := s.engine.Enqueue(r.Context(), it)
		if err != nil {
			out = append(out, itemRes{ResourceID: it.ResourceID, Error: domain.AsAppError(err)})
		} else {
			out = append(out, itemRes{ResourceID: it.ResourceID, Task: t, Created: created})
		}
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"results": out})
}

func (s *Server) handleDownloadItem(w http.ResponseWriter, r *http.Request) {
	tail := strings.TrimPrefix(r.URL.Path, "/api/v1/downloads/")
	parts := strings.Split(strings.Trim(tail, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeError(w, domain.ErrBadRequest("MISSING_TASK_ID", "缺少任务 ID"))
		return
	}
	id := parts[0]

	if len(parts) == 2 {
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		var (
			task *domain.DownloadTask
			err  error
		)
		switch parts[1] {
		case "pause":
			task, err = s.engine.Pause(id)
		case "resume":
			task, err = s.engine.Resume(id)
		case "retry":
			task, err = s.engine.Retry(id)
		default:
			writeError(w, domain.ErrNotFound("ACTION_NOT_FOUND", "未知任务控制动作"))
			return
		}
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, task)
		return
	}

	switch r.Method {
	case http.MethodGet:
		task, ok := s.store.GetTask(id)
		if !ok {
			writeError(w, domain.ErrNotFound("TASK_NOT_FOUND", "下载任务不存在"))
			return
		}
		writeJSON(w, http.StatusOK, task)
	case http.MethodDelete:
		if err := s.engine.CancelOrDelete(id); err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": id, "ok": true})
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleFilesRoot(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"files":      s.store.ListFiles(),
		"totalBytes": s.store.TotalStoredBytes(),
	})
}

func (s *Server) handleFilesMerge(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req struct {
		FileIDs []string `json:"fileIds"`
		Title   string   `json:"title"`
	}
	if err := decodeStrictJSON(r.Body, &req); err != nil {
		writeError(w, err)
		return
	}
	files := make([]domain.StoredFile, 0, len(req.FileIDs))
	for _, fid := range req.FileIDs {
		f, ok := s.store.GetFile(fid)
		if !ok {
			writeError(w, domain.ErrNotFound("FILE_NOT_FOUND", fmt.Sprintf("文件 %s 不存在", fid)))
			return
		}
		files = append(files, *f)
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "合并合集"
	}
	out, err := processor.MergeTextFiles(r.Context(), files, s.store.Layout().Root, s.store.Layout().Exports, title)
	if err != nil {
		writeError(w, err)
		return
	}
	saved, err := s.store.SaveFile(domain.StoredFile{
		ID:           fmt.Sprintf("file-merge-%d", time.Now().UnixNano()),
		Title:        title,
		Kind:         "merged",
		Filename:     out.Filename,
		RelativePath: out.RelativePath,
		MIME:         "text/plain; charset=utf-8",
		Encoding:     "utf-8",
		Size:         out.Size,
		SHA256:       out.SHA256,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, saved)
}

func (s *Server) handleFileItem(w http.ResponseWriter, r *http.Request) {
	tail := strings.TrimPrefix(r.URL.Path, "/api/v1/files/")
	parts := strings.Split(strings.Trim(tail, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeError(w, domain.ErrBadRequest("MISSING_FILE_ID", "缺少文件 ID"))
		return
	}
	f, ok := s.store.GetFile(parts[0])
	if !ok {
		writeError(w, domain.ErrNotFound("FILE_NOT_FOUND", "文件未登记或不存在"))
		return
	}

	if len(parts) == 2 && parts[1] == "convert" {
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		var req struct {
			Mode string `json:"mode"`
		}
		if err := decodeStrictJSON(r.Body, &req); err != nil {
			writeError(w, err)
			return
		}
		out, err := processor.ConvertFileScript(r.Context(), *f, s.store.Layout().Root, s.store.Layout().Exports, req.Mode)
		if err != nil {
			writeError(w, err)
			return
		}
		saved, err := s.store.SaveFile(domain.StoredFile{
			ID:           fmt.Sprintf("file-cc-%d", time.Now().UnixNano()),
			TaskID:       f.TaskID,
			ResourceID:   f.ResourceID,
			SourceID:     f.SourceID,
			Title:        f.Title,
			Authors:      f.Authors,
			Edition:      f.Edition,
			License:      f.License,
			DetailURL:    f.DetailURL,
			Kind:         "export",
			Filename:     out.Filename,
			RelativePath: out.RelativePath,
			MIME:         "text/plain; charset=utf-8",
			Encoding:     "utf-8",
			Size:         out.Size,
			SHA256:       out.SHA256,
		})
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, saved)
		return
	}

	if len(parts) == 2 && parts[1] == "remote-export" {
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		var req remote.ExportRequest
		if err := decodeStrictJSON(r.Body, &req); err != nil {
			writeError(w, err)
			return
		}
		exp := remote.Exporter{
			AllowHTTPForTest:      s.allowHTTPForTest,
			AllowPrivateIPForTest: s.allowPrivateIPForTest,
		}
		res, err := exp.ExportFile(r.Context(), s.store.GetSettings(), s.store.Layout().Root, *f, req)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
		return
	}

	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	if len(parts) == 1 {
		writeJSON(w, http.StatusOK, f)
		return
	}
	if parts[1] == "location" {
		absPath, err := security.SafeJoin(s.store.Layout().Root, filepath.FromSlash(f.RelativePath))
		if err != nil {
			writeError(w, err)
			return
		}
		if _, err := os.Stat(absPath); err != nil {
			writeError(w, domain.ErrNotFound("FILE_MISSING_ON_DISK", "磁盘上的成品文件不存在"))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"fileId":        f.ID,
			"filename":      f.Filename,
			"relativePath":  f.RelativePath,
			"directoryPath": filepath.ToSlash(filepath.Dir(absPath)),
			"filePath":      filepath.ToSlash(absPath),
			"target":        "container",
		})
		return
	}
	if parts[1] == "excerpt" {
		absPath, err := security.SafeJoin(s.store.Layout().Root, filepath.FromSlash(f.RelativePath))
		if err != nil {
			writeError(w, err)
			return
		}
		info, err := os.Stat(absPath)
		if err != nil {
			writeError(w, domain.ErrNotFound("FILE_MISSING_ON_DISK", "磁盘上的成品文件不存在"))
			return
		}
		if info.Size() > 20*1024*1024 {
			writeError(w, domain.ErrBadRequest("FILE_TOO_LARGE", "文本文件过大，无法提取朗读片段"))
			return
		}
		raw, err := os.ReadFile(absPath)
		if err != nil {
			writeError(w, err)
			return
		}
		dec := processor.DecodeToUTF8(r.Context(), raw, f.Encoding)
		if dec.NeedsConfirm || strings.TrimSpace(dec.Text) == "" {
			writeError(w, domain.ErrBadRequest("NO_TEXT_CONTENT", "该文件不含可直接朗读的纯文本内容"))
			return
		}
		maxChars := 800
		if q := strings.TrimSpace(r.URL.Query().Get("maxChars")); q != "" {
			if n, err := strconv.Atoi(q); err == nil && n >= 50 && n <= 1200 {
				maxChars = n
			}
		}
		runes := []rune(strings.TrimSpace(dec.Text))
		totalChars := len(runes)
		truncated := false
		if len(runes) > maxChars {
			runes = runes[:maxChars]
			truncated = true
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"fileId":     f.ID,
			"title":      f.Title,
			"filename":   f.Filename,
			"encoding":   dec.DetectedEncoding,
			"text":       string(runes),
			"truncated":  truncated,
			"totalChars": totalChars,
		})
		return
	}
	if parts[1] != "content" {
		writeError(w, domain.ErrNotFound("ROUTE_NOT_FOUND", "未知文件子路径"))
		return
	}
	absPath, err := security.SafeJoin(s.store.Layout().Root, filepath.FromSlash(f.RelativePath))
	if err != nil {
		writeError(w, err)
		return
	}
	fp, err := os.Open(absPath)
	if err != nil {
		writeError(w, domain.ErrNotFound("FILE_MISSING_ON_DISK", "磁盘上的成品文件不存在"))
		return
	}
	defer fp.Close()

	mimeType := f.MIME
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	safeName := security.SanitizeFilename(f.Filename)
	w.Header().Set("Content-Type", mimeType)
	// RFC 2231 keeps Unicode out of the raw response headers.
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": safeName}))
	_, _ = io.Copy(w, fp)
}

func (s *Server) handleLibrarySearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	kw := r.URL.Query().Get("q")
	hits := processor.SearchLocalLibrary(s.store, kw, 50)
	writeJSON(w, http.StatusOK, map[string]any{
		"keyword": kw,
		"hits":    hits,
	})
}

func (s *Server) handleFavoritesRoot(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"favorites": s.store.ListFavorites()})
	case http.MethodPost:
		var fav domain.FavoriteItem
		if err := decodeStrictJSON(r.Body, &fav); err != nil {
			writeError(w, err)
			return
		}
		if fav.ResourceID == "" {
			writeError(w, domain.ErrBadRequest("MISSING_RESOURCE_ID", "缺少 resourceId"))
			return
		}
		if fav.ID == "" {
			fav.ID = fmt.Sprintf("fav-%d", time.Now().UnixNano())
		}
		saved, err := s.store.AddFavorite(fav)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, saved)
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleFavoriteItem(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		writeMethodNotAllowed(w)
		return
	}
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/v1/favorites/"), "/")
	if err := s.store.DeleteFavorite(id); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
}

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"history": s.store.ListHistory()})
	case http.MethodDelete:
		if err := s.store.ClearHistory(); err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"cleared": true})
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.store.GetSettings())
	case http.MethodPut:
		var cfg domain.AppSettings
		if err := decodeStrictJSON(r.Body, &cfg); err != nil {
			writeError(w, err)
			return
		}
		if cfg.MaxConcurrentGlobal < 1 || cfg.MaxConcurrentGlobal > 8 {
			writeError(w, domain.ErrBadRequest("INVALID_SETTING", "全局并发数须在 1-8 之间"))
			return
		}
		if cfg.MaxConcurrentPerHost < 1 || cfg.MaxConcurrentPerHost > 4 {
			writeError(w, domain.ErrBadRequest("INVALID_SETTING", "单站并发数须在 1-4 之间"))
			return
		}
		if !processor.ValidateScriptMode(cfg.DefaultScriptConvert) {
			writeError(w, domain.ErrBadRequest("INVALID_SETTING", "默认简繁转换模式非法"))
			return
		}
		// Never allow unapproved external writes via settings toggle alone without explicit contract.
		cfg.Integrations.ExternalWritesEnabled = false
		if err := s.store.SaveSettings(cfg); err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, cfg)
	default:
		writeMethodNotAllowed(w)
	}
}

func (s *Server) handleAria2Test(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	client := download.Aria2Client{
		AllowHTTPForTest:      s.allowHTTPForTest,
		AllowPrivateIPForTest: s.allowPrivateIPForTest,
	}
	ver, err := client.GetVersion(r.Context(), s.store.GetSettings().Aria2)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"healthy": true,
		"version": ver,
	})
}

func (s *Server) handleIntegrationsCapabilities(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"capabilities": integrations.ListCapabilities(s.store.GetSettings(), s.store.Layout().Adapters),
	})
}

func (s *Server) handleIntegrationsExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req integrations.ExportRequest
	if err := decodeStrictJSON(r.Body, &req); err != nil {
		writeError(w, err)
		return
	}
	saved, err := integrations.BuildSafeExport(r.Context(), s.store, req)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, saved)
}

func (s *Server) handleIntegrationsMCP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req integrations.MCPRequest
	if err := decodeStrictJSON(r.Body, &req); err != nil {
		writeError(w, err)
		return
	}
	resp, err := integrations.HandleMCP(r.Context(), s.store.GetSettings(), s.store, s.search, req)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func decodeStrictJSON(body io.Reader, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(body, 2*1024*1024+1))
	if err != nil {
		return domain.ErrBadRequest("READ_BODY_FAILED", "读取请求体失败")
	}
	if len(raw) > 2*1024*1024 {
		return domain.ErrBadRequest("BODY_TOO_LARGE", "请求体超过 2 MiB 限制")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return domain.ErrBadRequest("INVALID_JSON", fmt.Sprintf("请求 JSON 非法或包含未允许字段: %v", err))
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, err error) {
	ae := domain.AsAppError(err)
	status := ae.HTTPStatus
	if status <= 0 {
		status = http.StatusInternalServerError
	}
	writeJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":      ae.Code,
			"message":   security.RedactText(ae.Message),
			"retryable": ae.Retryable,
		},
	})
}

func writeMethodNotAllowed(w http.ResponseWriter) {
	writeError(w, domain.NewError("METHOD_NOT_ALLOWED", http.StatusMethodNotAllowed, false, "不支持的 HTTP 方法", nil))
}
