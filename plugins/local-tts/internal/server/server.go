// Package server exposes the local-tts HTTP API and the static console UI.
package server

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/service"
)

// MaxBodyBytes caps every API request body.
const MaxBodyBytes = 64 * 1024

var callerIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// Options configures the server.
type Options struct {
	UI            fs.FS  // static UI assets rooted at the ui/ directory
	Secret        string // platform-injected X-LWT-Internal-Secret
	AllowLoopback bool   // tests only: permit loopback peers without the platform secret
	Logger        *log.Logger
}

// Server is the HTTP handler for the plugin.
type Server struct {
	opts    Options
	svc     *service.Service
	mux     *http.ServeMux
	handler http.Handler
}

// New builds a Server.
func New(svc *service.Service, opts Options) *Server {
	s := &Server{opts: opts, svc: svc, mux: http.NewServeMux()}
	s.register()
	s.handler = s.middleware(s.mux)
	return s
}

// Handler returns the root handler.
func (s *Server) Handler() http.Handler { return s.handler }

func (s *Server) register() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/meta", s.handleMeta)
	s.mux.HandleFunc("GET /api/status", s.handleStatus)
	s.mux.HandleFunc("GET /api/settings", s.handleGetSettings)
	s.mux.HandleFunc("PUT /api/settings", s.handlePutSettings)
	s.mux.HandleFunc("GET /api/credentials", s.handleCredentials)
	s.mux.HandleFunc("PUT /api/credentials/{provider}", s.handlePutCredential)
	s.mux.HandleFunc("GET /api/voices", s.handleVoices)
	s.mux.HandleFunc("POST /api/synthesize", s.handleSynthesize)
	s.mux.HandleFunc("POST /api/preview", s.handlePreview)
	s.mux.HandleFunc("GET /api/audio/{id}", s.handleAudio)
	s.mux.HandleFunc("HEAD /api/audio/{id}", s.handleAudio)
	s.mux.HandleFunc("GET /api/audio/{id}/chunk", s.handleAudioChunk)
	s.mux.HandleFunc("DELETE /api/cache", s.handleClearCache)
	s.mux.HandleFunc("GET /api/logs", s.handleLogs)
	s.mux.HandleFunc("GET /api/models", s.handleModels)
	s.mux.HandleFunc("POST /api/models/{engine}/download", s.handleModelDownload)
	s.mux.HandleFunc("POST /api/models/{engine}/release", s.handleModelRelease)
	s.mux.HandleFunc("POST /api/models/{engine}/{id}/activate", s.handleModelActivate)
	s.mux.HandleFunc("POST /api/models/{engine}/{id}/disable", s.handleModelDisable)
	s.mux.HandleFunc("DELETE /api/models/{engine}/{id}", s.handleModelUninstall)
	s.mux.HandleFunc("/api/", s.handleAPINotFound)
	s.mux.HandleFunc("/", s.handleStatic)
}

// --- middleware -------------------------------------------------------------

func (s *Server) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("Referrer-Policy", "same-origin")
		if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/health" {
			w.Header().Set("Cache-Control", "no-store")
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			r.Body = http.MaxBytesReader(w, r.Body, MaxBodyBytes)
		}
		if requiresAuth(r.URL.Path) && !s.authorized(r) {
			writeJSON(w, http.StatusUnauthorized, model.ErrorResponse{Error: "需要平台会话或受信任插件鉴权", Code: "unauthorized"})
			return
		}
		// Plugin-to-plugin callers are restricted to the synthesis contract.
		if caller := s.callerPlugin(r); caller == "invalid" {
			writeJSON(w, http.StatusForbidden, model.ErrorResponse{Error: "调用方标识不合法", Code: "forbidden_caller"})
			return
		} else if caller != "" && !allowedForPluginCaller(r) {
			writeJSON(w, http.StatusForbidden, model.ErrorResponse{Error: "该接口仅允许平台会话访问", Code: "forbidden_caller"})
			return
		}
		if isWriteMethod(r.Method) && !s.sameOrigin(r) {
			writeJSON(w, http.StatusForbidden, model.ErrorResponse{Error: "拒绝跨站写请求", Code: "csrf"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func requiresAuth(p string) bool {
	return p == "/health" || p == "/api" || strings.HasPrefix(p, "/api/")
}

func allowedForPluginCaller(r *http.Request) bool {
	p := r.URL.Path
	m := r.Method
	if p == "/health" || p == "/api/health" || p == "/api/status" || p == "/api/voices" || p == "/api/meta" {
		return m == http.MethodGet || m == http.MethodHead
	}
	if p == "/api/synthesize" || p == "/api/preview" {
		return m == http.MethodPost
	}
	if strings.HasPrefix(p, "/api/audio/") {
		return m == http.MethodGet || m == http.MethodHead
	}
	return false
}

func (s *Server) authorized(r *http.Request) bool {
	if s.opts.Secret != "" {
		got := r.Header.Get("X-LWT-Internal-Secret")
		if subtle.ConstantTimeCompare([]byte(got), []byte(s.opts.Secret)) == 1 {
			return true
		}
	}
	if s.opts.AllowLoopback && isLoopbackRemote(r.RemoteAddr) {
		return true
	}
	return false
}

func (s *Server) callerPlugin(r *http.Request) string {
	raw := strings.TrimSpace(r.Header.Get("X-LWT-Caller-Plugin"))
	if raw == "" {
		return ""
	}
	if !callerIDRe.MatchString(raw) {
		return "invalid"
	}
	return raw
}

func isLoopbackRemote(remote string) bool {
	if remote == "" {
		return false
	}
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		host = remote
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func isWriteMethod(m string) bool {
	switch m {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	return false
}

func (s *Server) sameOrigin(r *http.Request) bool {
	if fs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); fs != "" {
		if fs == "cross-site" || fs == "same-site" {
			return false
		}
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	if isLoopbackRemote(r.RemoteAddr) || s.opts.AllowLoopback {
		if strings.EqualFold(u.Hostname(), hostOnly(r.Host)) {
			return true
		}
	}
	return false
}

func hostOnly(h string) string {
	if host, _, err := net.SplitHostPort(h); err == nil {
		return host
	}
	return h
}

// --- helpers -----------------------------------------------------------------

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(true)
	_ = enc.Encode(v)
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, model.ErrorResponse{Error: msg, Code: code})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	if ct := r.Header.Get("Content-Type"); ct != "" {
		mt, _, err := mime.ParseMediaType(ct)
		if err != nil || mt != "application/json" {
			return &model.ValidationError{Message: "Content-Type 必须为 application/json"}
		}
	}
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, MaxBodyBytes))
	if err := dec.Decode(dst); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return &model.ValidationError{Message: "请求体过大"}
		}
		if errors.Is(err, io.EOF) {
			return &model.ValidationError{Message: "请求体不能为空"}
		}
		return &model.ValidationError{Message: "请求 JSON 格式错误"}
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return &model.ValidationError{Message: "请求 JSON 包含多余内容"}
	}
	return nil
}

func (s *Server) handleServiceErr(w http.ResponseWriter, err error) {
	var ve *model.ValidationError
	var tl *model.TooLongError
	var od *model.OnlineDisabledError
	var nc *model.NotConfiguredError
	var busy *model.BusyError
	var te *model.TimeoutError
	var ia *model.InvalidAudioError
	var ue *model.UpstreamError
	var be *model.BackendError
	var nf *model.NotFoundError
	switch {
	case errors.As(err, &ve):
		writeJSON(w, http.StatusBadRequest, model.ErrorResponse{Error: ve.Error(), Code: "invalid_request"})
	case errors.As(err, &tl):
		writeJSON(w, http.StatusRequestEntityTooLarge, model.ErrorResponse{Error: tl.Error(), Code: "too_long"})
	case errors.As(err, &od):
		writeJSON(w, http.StatusForbidden, model.ErrorResponse{Error: od.Error(), Code: "online_disabled"})
	case errors.As(err, &nc):
		writeJSON(w, http.StatusUnprocessableEntity, model.ErrorResponse{Error: nc.Error(), Code: "not_configured"})
	case errors.As(err, &busy):
		writeJSON(w, http.StatusTooManyRequests, model.ErrorResponse{Error: busy.Error(), Code: "busy"})
	case errors.As(err, &te):
		writeJSON(w, http.StatusGatewayTimeout, model.ErrorResponse{Error: te.Error(), Code: "timeout"})
	case errors.As(err, &ia):
		writeJSON(w, http.StatusBadGateway, model.ErrorResponse{Error: ia.Error(), Code: "invalid_audio"})
	case errors.As(err, &ue):
		writeJSON(w, http.StatusBadGateway, model.ErrorResponse{Error: ue.Error(), Code: "upstream"})
	case errors.As(err, &be):
		writeJSON(w, http.StatusBadGateway, model.ErrorResponse{Error: be.Error(), Code: "backend_error"})
	case errors.As(err, &nf):
		writeJSON(w, http.StatusNotFound, model.ErrorResponse{Error: nf.Error(), Code: "not_found"})
	default:
		if s.opts.Logger != nil {
			s.opts.Logger.Printf("internal error: %v", err)
		}
		writeErr(w, http.StatusInternalServerError, "internal", "服务器内部错误")
	}
}

// --- handlers ----------------------------------------------------------------

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	st := s.svc.Status(r.Context())
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	cfg := s.svc.Settings()
	writeJSON(w, http.StatusOK, map[string]any{
		"version":        model.Version,
		"backends":       model.Backends(),
		"providers":      model.Providers(),
		"onlineBackends": []string{model.BackendEdgeTTS, model.BackendOpenAI, model.BackendAzure},
		"localBackends":  []string{model.BackendPiper, model.BackendKokoro, model.BackendLocalOpen},
		"paidBackends":   []string{model.BackendOpenAI, model.BackendAzure},
		"limits": map[string]any{
			"maxChars":       []int{service.MinMaxChars, service.MaxMaxChars},
			"timeoutSec":     []int{service.MinTimeoutSec, service.MaxTimeoutSec},
			"maxConcurrency": []int{service.MinConcurrency, service.MaxConcurrency},
			"cacheMaxMB":     []int{service.MinCacheMB, service.MaxCacheMB},
			"maxDurationSec": []int{service.MinMaxDurationSec, service.MaxMaxDurationSec},
			"speed":          []float64{service.MinSpeed, service.MaxSpeed},
		},
		"samples": map[string]string{
			"en": service.SampleEnglish,
			"zh": service.SampleChinese,
		},
		"defaults": map[string]any{
			"backend":       model.BackendPiper,
			"online":        false,
			"fallbackOrder": model.DefaultFallbackOrder(),
			"maxChars":      cfg.MaxChars,
			"timeoutSec":    cfg.TimeoutSec,
			"defaultSpeed":  cfg.DefaultSpeed,
		},
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.svc.Status(r.Context()))
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"settings":    s.svc.Settings(),
		"credentials": s.svc.CredentialStatus(),
	})
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var patch model.SettingsPatch
	if err := decodeJSON(w, r, &patch); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	cfg, reset, err := s.svc.UpdateSettings(patch)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"settings":         cfg,
		"credentials":      s.svc.CredentialStatus(),
		"resetCredentials": reset,
	})
}

func (s *Server) handleCredentials(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"credentials": s.svc.CredentialStatus()})
}

func (s *Server) handlePutCredential(w http.ResponseWriter, r *http.Request) {
	provider := r.PathValue("provider")
	var req struct {
		APIKey string `json:"apiKey"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	view, err := s.svc.SetCredential(provider, req.APIKey)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"credential":  view,
		"credentials": s.svc.CredentialStatus(),
	})
}

func (s *Server) handleVoices(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.svc.Voices(r.Context()))
}

func (s *Server) handleSynthesize(w http.ResponseWriter, r *http.Request) {
	var req model.SynthesizeRequest
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(s.svc.Settings().TimeoutSec+5)*time.Second)
	defer cancel()
	meta, err := s.svc.Synthesize(ctx, req)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handlePreview(w http.ResponseWriter, r *http.Request) {
	var req model.SynthesizeRequest
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(s.svc.Settings().TimeoutSec+5)*time.Second)
	defer cancel()
	meta, err := s.svc.Preview(ctx, req)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleAudio(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if len(id) != 64 || !isHex(id) {
		writeErr(w, http.StatusBadRequest, "invalid_id", "音频标识无效")
		return
	}
	data, entry, err := s.svc.Audio(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "not_found", "音频不存在或已过期")
		return
	}
	w.Header().Set("Content-Type", "audio/wav")
	w.Header().Set("Content-Disposition", `inline; filename="tts-`+id[:12]+`.wav"`)
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	modTime := entry.Created
	if modTime.IsZero() {
		modTime = time.Unix(0, 0)
	}
	http.ServeContent(w, r, "tts.wav", modTime, strings.NewReader(string(data)))
}

// handleAudioChunk returns a bounded slice of cached audio as base64 JSON so
// plugin callers can transfer long WAV files through the host broker without
// exceeding its 256 KiB response cap or truncating the article.
func (s *Server) handleAudioChunk(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if len(id) != 64 || !isHex(id) {
		writeErr(w, http.StatusBadRequest, "invalid_id", "音频标识无效")
		return
	}
	data, entry, err := s.svc.Audio(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "not_found", "音频不存在或已过期")
		return
	}
	q := r.URL.Query()
	offset := 0
	if raw := q.Get("offset"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 0 {
			writeErr(w, http.StatusBadRequest, "invalid_request", "offset 必须为非负整数")
			return
		}
		offset = v
	}
	length := 64 * 1024
	if raw := q.Get("length"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v <= 0 || v > model.MaxAudioChunkBytes {
			writeErr(w, http.StatusBadRequest, "invalid_request", "length 超出允许范围")
			return
		}
		length = v
	}
	if offset > len(data) || (offset == len(data) && len(data) > 0) {
		writeErr(w, http.StatusRequestedRangeNotSatisfiable, "invalid_request", "offset 超出音频长度")
		return
	}
	end := offset + length
	if end > len(data) {
		end = len(data)
	}
	chunk := data[offset:end]
	sha := entry.SHA256
	if sha == "" {
		// Entry always carries SHA256; fall back to empty only for legacy cache files.
		sha = ""
	}
	writeJSON(w, http.StatusOK, model.AudioChunk{
		AudioID:    id,
		Offset:     offset,
		Length:     len(chunk),
		TotalBytes: int64(len(data)),
		SHA256:     sha,
		EOF:        end >= len(data),
		DataBase64: base64.StdEncoding.EncodeToString(chunk),
	})
}

func isHex(s string) bool {
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func (s *Server) handleClearCache(w http.ResponseWriter, r *http.Request) {
	removed, freed, err := s.svc.ClearCache()
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"removed": removed, "freedBytes": freed, "cache": s.svc.Status(r.Context()).Cache})
}

func (s *Server) handleLogs(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"lines": s.svc.Logs()})
}

func (s *Server) handleModels(w http.ResponseWriter, r *http.Request) {
	resp, err := s.svc.Models(r.Context())
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleModelDownload(w http.ResponseWriter, r *http.Request) {
	engine := r.PathValue("engine")
	var req struct {
		ID string `json:"id"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	info, err := s.svc.DownloadModel(r.Context(), engine, req.ID)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"model": info})
}

func (s *Server) handleModelRelease(w http.ResponseWriter, r *http.Request) {
	engine := r.PathValue("engine")
	n, err := s.svc.ReleaseEngine(engine)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"engine": engine, "killed": n})
}

func (s *Server) handleModelActivate(w http.ResponseWriter, r *http.Request) {
	engine, id := r.PathValue("engine"), r.PathValue("id")
	info, err := s.svc.ActivateModel(engine, id)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"model": info, "settings": s.svc.Settings()})
}

func (s *Server) handleModelDisable(w http.ResponseWriter, r *http.Request) {
	engine, id := r.PathValue("engine"), r.PathValue("id")
	info, err := s.svc.DisableModel(engine, id)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"model": info, "settings": s.svc.Settings()})
}

func (s *Server) handleModelUninstall(w http.ResponseWriter, r *http.Request) {
	engine, id := r.PathValue("engine"), r.PathValue("id")
	info, err := s.svc.UninstallModel(engine, id)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"model": info})
}

func (s *Server) handleAPINotFound(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotFound, "not_found", "接口不存在")
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method", "不支持的请求方法")
		return
	}
	ui := s.opts.UI
	if ui == nil {
		writeErr(w, http.StatusNotFound, "not_found", "UI 未配置")
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(clean, "/")
	if strings.Contains(rel, "..") {
		writeErr(w, http.StatusBadRequest, "invalid_path", "非法路径")
		return
	}
	if rel == "" || rel == "." || path.Ext(rel) == "" {
		rel = "index.html"
	}
	if !allowedAsset(rel) {
		writeErr(w, http.StatusNotFound, "not_found", "资源不存在")
		return
	}
	f, err := ui.Open(rel)
	if err != nil {
		writeErr(w, http.StatusNotFound, "not_found", "资源不存在")
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		writeErr(w, http.StatusNotFound, "not_found", "资源不存在")
		return
	}
	switch {
	case strings.HasSuffix(rel, ".html"):
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	case strings.HasSuffix(rel, ".js") || strings.HasSuffix(rel, ".mjs"):
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	case strings.HasSuffix(rel, ".css"):
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	default:
		if ct := mime.TypeByExtension(path.Ext(rel)); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
	}
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'")
	if rs, ok := f.(io.ReadSeeker); ok {
		http.ServeContent(w, r, rel, info.ModTime(), rs)
		return
	}
	_, _ = io.Copy(w, f)
}

func allowedAsset(rel string) bool {
	ext := strings.ToLower(path.Ext(rel))
	switch ext {
	case ".html", ".js", ".css", ".svg", ".png", ".ico", ".json", ".webmanifest":
		return true
	}
	return false
}
