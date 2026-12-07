package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"lwt/panorama-360/internal/model"
	"lwt/panorama-360/internal/share"
	"lwt/panorama-360/internal/store"
)

const defaultMaxUploadBytes int64 = 25 << 20 // 25 MiB

// Options configures the HTTP server for panorama-360.
type Options struct {
	Store          *store.VolumeStore
	Shares         *share.Store
	UIDir          string
	MaxUploadBytes int64
}

// Server exposes REST CRUD endpoints and optional static UI assets.
type Server struct {
	store          *store.VolumeStore
	shares         *share.Store
	limiter        *share.RateLimiter
	uiDir          string
	maxUploadBytes int64
	mux            *http.ServeMux
}

// New creates an initialized HTTP handler for panorama-360.
func New(opts Options) *Server {
	maxBytes := opts.MaxUploadBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxUploadBytes
	}
	s := &Server{
		store:          opts.Store,
		shares:         opts.Shares,
		limiter:        share.NewRateLimiter(5, 60*time.Second),
		uiDir:          opts.UIDir,
		maxUploadBytes: maxBytes,
		mux:            http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/plugins/panorama-360/") {
		r2 := r.Clone(r.Context())
		r2.URL.Path = strings.TrimPrefix(r.URL.Path, "/plugins/panorama-360")
		s.dispatch(w, r2)
		return
	}
	s.dispatch(w, r)
}

func (s *Server) dispatch(w http.ResponseWriter, r *http.Request) {
	if s.shares != nil && r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/s/assets/") {
		s.handleShareAsset(w, r)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/items", s.handleList)
	s.mux.HandleFunc("POST /api/items", s.handleCreate)
	s.mux.HandleFunc("GET /api/items/{id}", s.handleGet)
	s.mux.HandleFunc("PATCH /api/items/{id}", s.handlePatch)
	s.mux.HandleFunc("DELETE /api/items/{id}", s.handleDelete)
	s.mux.HandleFunc("GET /api/items/{id}/image", s.handleImage)
	s.mux.HandleFunc("GET /api/items/{id}/thumb", s.handleThumb)

	if s.shares != nil {
		s.mux.HandleFunc("GET /api/shares", s.handleShareList)
		s.mux.HandleFunc("POST /api/shares", s.handleShareCreate)
		s.mux.HandleFunc("PATCH /api/shares/{id}", s.handleSharePatch)
		s.mux.HandleFunc("DELETE /api/shares/{id}", s.handleShareDelete)

		s.mux.HandleFunc("GET /s/{token}", s.handleSharePage)
		s.mux.HandleFunc("GET /s/{token}/meta", s.handleShareMeta)
		s.mux.HandleFunc("POST /s/{token}/verify", s.handleShareVerify)
		s.mux.HandleFunc("GET /s/{token}/image", s.handleShareImage)
	}

	if s.uiDir != "" {
		fs := http.FileServer(http.Dir(s.uiDir))
		s.mux.Handle("GET /", fs)
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
		"count":  s.store.Count(),
	})
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	proj := r.URL.Query().Get("projection")
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	pageSize, _ := strconv.Atoi(r.URL.Query().Get("pageSize"))
	writeJSON(w, http.StatusOK, s.store.List(q, proj, page, pageSize))
}

func (s *Server) handleCreate(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, s.maxUploadBytes+1024*1024)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "上传文件超出大小限制")
			return
		}
		writeError(w, http.StatusBadRequest, "无效的 multipart/form-data 请求")
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	file, header, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "缺少 file 上传字段")
		return
	}
	defer file.Close()

	limited := io.LimitReader(file, s.maxUploadBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		writeError(w, http.StatusBadRequest, "读取上传文件失败")
		return
	}
	if int64(len(data)) > s.maxUploadBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "上传文件超出大小限制")
		return
	}
	if len(data) == 0 {
		writeError(w, http.StatusBadRequest, "不允许上传空文件")
		return
	}

	// Abort before disk write if client already disconnected.
	select {
	case <-r.Context().Done():
		return
	default:
	}

	title := r.FormValue("title")
	desc := r.FormValue("description")
	proj := r.FormValue("projection")
	tags := splitTags(r.FormValue("tags"))

	item, err := s.store.Create(header.Filename, title, desc, proj, tags, data)
	if err != nil {
		if errors.Is(err, model.ErrInvalidMedia) {
			writeError(w, http.StatusUnsupportedMediaType, "仅支持有效的 JPEG / PNG / WebP 全景图片")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) handleGet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	item, err := s.store.Get(id)
	if err != nil {
		if errors.Is(err, model.ErrNotFound) {
			writeError(w, http.StatusNotFound, "未找到指定的全景图")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handlePatch(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req model.PatchRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}

	item, err := s.store.Update(id, req)
	if err != nil {
		switch {
		case errors.Is(err, model.ErrNotFound):
			writeError(w, http.StatusNotFound, "未找到指定的全景图")
		case errors.Is(err, model.ErrInvalidInput):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.store.Delete(id); err != nil {
		if errors.Is(err, model.ErrNotFound) {
			writeError(w, http.StatusNotFound, "未找到指定的全景图")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if s.shares != nil {
		s.shares.DeleteByItemID(id)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"deleted": true,
		"id":      id,
	})
}

func (s *Server) handleImage(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	path, item, err := s.store.OriginalPath(id)
	if err != nil {
		writeError(w, http.StatusNotFound, "未找到全景原图")
		return
	}
	serveImmutableFile(w, r, path, item.MimeType, fmt.Sprintf(`"%s-orig"`, item.ID))
}

func (s *Server) handleThumb(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	path, mime, err := s.store.ThumbPath(id)
	if err != nil {
		writeError(w, http.StatusNotFound, "未找到全景缩略图")
		return
	}
	serveImmutableFile(w, r, path, mime, fmt.Sprintf(`"%s-thumb"`, filepath.Base(id)))
}

func serveImmutableFile(w http.ResponseWriter, r *http.Request, path, mime, etag string) {
	f, err := os.Open(path)
	if err != nil {
		writeError(w, http.StatusNotFound, "文件读取失败")
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		writeError(w, http.StatusNotFound, "文件状态不可用")
		return
	}

	w.Header().Set("Content-Type", mime)
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	http.ServeContent(w, r, info.Name(), info.ModTime().Round(time.Second), f)
}

func splitTags(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
