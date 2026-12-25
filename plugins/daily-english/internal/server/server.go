// Package server exposes the plugin HTTP API and the static console UI.
package server

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/daily-english/internal/llm"
	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/service"
	"linuxwebtool.local/daily-english/internal/store"
)

// MaxBodyBytes caps every API request body (well under 1 MiB).
const MaxBodyBytes = 256 * 1024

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
	s.mux.HandleFunc("GET /api/settings", s.handleGetSettings)
	s.mux.HandleFunc("PUT /api/settings", s.handlePutSettings)
	s.mux.HandleFunc("PUT /api/credential", s.handlePutCredential)
	s.mux.HandleFunc("POST /api/settings/test", s.handleTestEndpoint)
	s.mux.HandleFunc("GET /api/days", s.handleListDays)
	s.mux.HandleFunc("POST /api/days/generate", s.handleGenerate)
	s.mux.HandleFunc("GET /api/days/{date}", s.handleGetDay)
	s.mux.HandleFunc("DELETE /api/days/{date}", s.handleDeleteDay)
	s.mux.HandleFunc("POST /api/days/{date}/submit", s.handleSubmit)
	s.mux.HandleFunc("GET /api/days/{date}/attempts", s.handleAttempts)
	s.mux.HandleFunc("POST /api/days/{date}/retest", s.handleRetest)
	s.mux.HandleFunc("POST /api/days/{date}/attempts", s.handleStartAttempt)
	s.mux.HandleFunc("GET /api/days/{date}/audio", s.handleAudio)
	s.mux.HandleFunc("GET /api/days/{date}/audio/{key}", s.handleAudioFile)
	s.mux.HandleFunc("HEAD /api/days/{date}/audio/{key}", s.handleAudioFile)
	s.mux.HandleFunc("POST /api/days/{date}/audio/prefetch", s.handleAudioPrefetch)
	s.mux.HandleFunc("POST /api/days/{date}/playback", s.handlePlayback)
	s.mux.HandleFunc("POST /api/tts/speak", s.handleTTSSpeak)
	s.mux.HandleFunc("POST /api/lookup", s.handleLookup)
	s.mux.HandleFunc("GET /api/logs", s.handleLogs)
	s.mux.HandleFunc("GET /api/meta", s.handleMeta)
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
		// Body cap.
		r.Body = http.MaxBytesReader(w, r.Body, MaxBodyBytes)
		// Authentication: the platform ingress (subpath_proxy + platform_session)
		// strips forged X-LWT-* headers and injects X-LWT-Internal-Secret for
		// authenticated requests. Static UI assets are public (no secrets) so the
		// console shell can load; every API and health endpoint stays protected.
		if requiresAuth(r.URL.Path) && !s.authorized(r) {
			writeJSON(w, http.StatusUnauthorized, model.ErrorResponse{Error: "需要平台会话鉴权", Code: "unauthorized"})
			return
		}
		// CSRF guard for state-changing requests.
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

// sameOrigin blocks cross-site writes. The platform ingress rewrites Origin
// to the upstream authority for forwarded requests; browsers on the same host
// send Sec-Fetch-Site: same-origin. Non-browser callers (no browser headers)
// are allowed because they already passed the session secret check.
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
	// When the ingress rewrote Origin to the upstream authority, compare host
	// without port as a fallback (loopback upstream).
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
			return &service.ValidationError{Message: "Content-Type 必须为 application/json"}
		}
	}
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, MaxBodyBytes))
	if err := dec.Decode(dst); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return &service.ValidationError{Message: "请求体过大"}
		}
		if errors.Is(err, io.EOF) {
			return &service.ValidationError{Message: "请求体不能为空"}
		}
		return &service.ValidationError{Message: "请求 JSON 格式错误"}
	}
	// Reject trailing garbage.
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return &service.ValidationError{Message: "请求 JSON 包含多余内容"}
	}
	return nil
}

func (s *Server) handleServiceErr(w http.ResponseWriter, err error) {
	var busy *service.BusyError
	var nocred *service.NoCredentialsError
	var ve *service.ValidationError
	var ce *service.ConflictError
	var se *llm.StatusError
	switch {
	case errors.As(err, &busy):
		writeJSON(w, http.StatusConflict, model.ErrorResponse{Error: busy.Error(), Code: "busy", Busy: true, Day: busy.Date})
	case errors.As(err, &nocred):
		writeJSON(w, http.StatusUnprocessableEntity, model.ErrorResponse{Error: nocred.Error(), Code: "no_credentials"})
	case errors.As(err, &ve):
		writeJSON(w, http.StatusBadRequest, model.ErrorResponse{Error: ve.Message, Code: "invalid_request"})
	case errors.As(err, &se):
		writeJSON(w, http.StatusBadGateway, model.ErrorResponse{Error: "上游模型错误: " + llm.SanitizeSummary(se.Error(), 160), Code: "upstream"})
	case errors.As(err, &ce):
		writeJSON(w, http.StatusConflict, model.ErrorResponse{Error: ce.Message, Code: "conflict"})
	case errors.Is(err, service.ErrNotFound):
		writeErr(w, http.StatusNotFound, "not_found", "未找到对应内容")
	default:
		if s.opts.Logger != nil {
			s.opts.Logger.Printf("internal error: %s", llm.SanitizeSummary(err.Error(), 200))
		}
		writeErr(w, http.StatusInternalServerError, "internal", "服务器内部错误")
	}
}

// --- handlers ----------------------------------------------------------------

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	sched := s.svc.SchedulerStatus()
	hasKey, _, _ := s.svc.SecretMeta()
	cfg := s.svc.Settings()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"version": service.Version,
		"scheduler": map[string]any{
			"enabled":     sched.Enabled,
			"running":     sched.Running,
			"next_run_at": sched.NextRunAt,
			"timezone":    sched.Timezone,
			"time":        sched.Time,
			"catchUp":     sched.CatchUp,
		},
		"llm": map[string]any{
			"configured": cfg.Endpoint.BaseURL != "" && hasKey,
		},
		"tts":  s.svc.TTSStatus(),
		"time": s.svc.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"version":  service.Version,
		"topics":   service.Topics(),
		"levels":   []string{model.LevelA2, model.LevelB1},
		"ttsModes": []string{model.TTSModeAuto, model.TTSModeLocal, model.TTSModeBrowser},
	})
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	view := s.svc.SettingsView()
	writeJSON(w, http.StatusOK, map[string]any{
		"settings":  view,
		"scheduler": s.svc.SchedulerStatus(),
	})
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var payload service.SettingsPayload
	if err := decodeJSON(w, r, &payload); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	view, err := s.svc.UpdateSettings(payload)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"settings":  view,
		"scheduler": s.svc.SchedulerStatus(),
	})
}

func (s *Server) handlePutCredential(w http.ResponseWriter, r *http.Request) {
	var req struct {
		APIKey string `json:"apiKey"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	cred, err := s.svc.SetCredential(req.APIKey)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"credential": cred, "hasKey": cred.HasKey, "maskedTail": cred.MaskedTail})
}

func (s *Server) handleTestEndpoint(w http.ResponseWriter, r *http.Request) {
	// Body is ignored on purpose: only the saved endpoint + saved credential
	// are ever probed (no temporary URL can carry the stored key).
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	result := s.svc.TestEndpoint(ctx)
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleListDays(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	from, to := q.Get("from"), q.Get("to")
	limit := 0
	if l := q.Get("limit"); l != "" {
		n, err := strconv.Atoi(l)
		if err != nil || n < 0 || n > 2000 {
			s.handleServiceErr(w, &service.ValidationError{Message: "limit 必须为 0-2000 的整数"})
			return
		}
		limit = n
	}
	filter := store.ValidDate(from) || store.ValidDate(to)
	withDeleted := q.Get("includeDeleted") == "true"
	items, err := s.svc.ListDays(from, to, withDeleted, limit)
	if filter && err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"days": items, "count": len(items)})
}

func (s *Server) handleGenerate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Date   string `json:"date"`
		Level  string `json:"level"`
		Topic  string `json:"topic"`
		Source string `json:"source"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	source := req.Source
	if source != "host" {
		source = "manual"
	}
	res, err := s.svc.Generate(service.GenerateOptions{
		Date:   req.Date,
		Level:  req.Level,
		Topic:  req.Topic,
		Source: source,
	})
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	status := http.StatusAccepted
	if res.Status == model.StatusReady {
		status = http.StatusOK
	}
	writeJSON(w, status, res)
}

func (s *Server) handleGetDay(w http.ResponseWriter, r *http.Request) {
	date := r.PathValue("date")
	view, err := s.svc.GetDay(date, r.URL.Query().Get("attemptId"))
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleDeleteDay(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.DeleteDay(r.PathValue("date")); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleStartAttempt(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Retest       bool   `json:"retest"`
		Shuffle      *bool  `json:"shuffle"`
		HidePrevious *bool  `json:"hidePrevious"`
		Seed         uint64 `json:"seed,omitempty"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(w, r, &req); err != nil {
			s.handleServiceErr(w, err)
			return
		}
	}
	shuffle := true
	if req.Shuffle != nil {
		shuffle = *req.Shuffle
	}
	hide := true
	if req.HidePrevious != nil {
		hide = *req.HidePrevious
	}
	pa, err := s.svc.CreateAttempt(r.PathValue("date"), req.Retest, shuffle, hide, req.Seed)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, pa)
}

func (s *Server) handleRetest(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Reshuffle    *bool  `json:"reshuffle"`
		HidePrevious *bool  `json:"hidePrevious"`
		Seed         uint64 `json:"seed,omitempty"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(w, r, &req); err != nil {
			s.handleServiceErr(w, err)
			return
		}
	}
	shuffle := true
	if req.Reshuffle != nil {
		shuffle = *req.Reshuffle
	}
	hide := true
	if req.HidePrevious != nil {
		hide = *req.HidePrevious
	}
	pa, err := s.svc.CreateAttempt(r.PathValue("date"), true, shuffle, hide, req.Seed)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"attemptId":     pa.AttemptID,
		"attempt":       pa,
		"questionOrder": pa.QuestionOrder,
		"date":          pa.Date,
		"retest":        true,
	})
}

func (s *Server) handleSubmit(w http.ResponseWriter, r *http.Request) {
	var req service.SubmitRequest
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	pa, err := s.svc.Submit(r.PathValue("date"), req)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"attempt": pa, "result": pa.Result})
}

func (s *Server) handleAttempts(w http.ResponseWriter, r *http.Request) {
	items, err := s.svc.AttemptHistory(r.PathValue("date"))
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"attempts": items, "attempt": s.svc.AttemptSummaryPublic(r.PathValue("date"))})
}

func (s *Server) handleAudio(w http.ResponseWriter, r *http.Request) {
	// Summary of persisted audio assets for the day; 404 no_audio when none
	// exist yet (browser-speech fallback remains available client-side).
	sum, err := s.svc.AudioSummary(r.PathValue("date"))
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	if len(sum.Items) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"reason":   "no_audio",
			"mode":     sum.Mode,
			"fallback": model.TTSModeBrowser,
			"message":  "尚无已生成的音频，可在页面点击“本地朗读”使用浏览器语音。",
		})
		return
	}
	writeJSON(w, http.StatusOK, sum)
}

func (s *Server) handleAudioPrefetch(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Force bool `json:"force"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(w, r, &req); err != nil {
			s.handleServiceErr(w, err)
			return
		}
	}
	res, err := s.svc.TriggerPrefetch(r.PathValue("date"), req.Force)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	status := http.StatusOK
	if res.Started {
		status = http.StatusAccepted
	}
	writeJSON(w, status, res)
}

func (s *Server) handleAudioFile(w http.ResponseWriter, r *http.Request) {
	date := r.PathValue("date")
	key := r.PathValue("key")
	data, err := s.svc.OpenAudio(date, key)
	if err != nil {
		var ve *service.ValidationError
		if errors.As(err, &ve) {
			writeJSON(w, http.StatusBadRequest, model.ErrorResponse{Error: ve.Message, Code: "invalid_request"})
			return
		}
		if errors.Is(err, os.ErrNotExist) {
			writeJSON(w, http.StatusNotFound, map[string]any{
				"reason":   "no_audio",
				"mode":     s.svc.TTSStatus().Mode,
				"fallback": model.TTSModeBrowser,
				"message":  "该音频尚未生成，可使用浏览器本地朗读。",
			})
			return
		}
		s.handleServiceErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "audio/wav")
	w.Header().Set("Content-Disposition", `inline; filename="daily-english-`+date+`-`+key+`.wav"`)
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("Accept-Ranges", "bytes")
	http.ServeContent(w, r, key+".wav", time.Now(), bytes.NewReader(data))
}

func (s *Server) handlePlayback(w http.ResponseWriter, r *http.Request) {
	var req service.PlaybackRequest
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	pa, err := s.svc.ReportPlayback(r.PathValue("date"), req)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"attempt": pa})
}

func (s *Server) handleLogs(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"lines": s.svc.LogTail(200)})
}

func (s *Server) handleAPINotFound(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotFound, "not_found", "接口不存在")
}

// staticFiles is set by main via embed to avoid an import cycle.
var staticFiles fs.FS

// SetStaticFS sets the embedded UI filesystem.
func SetStaticFS(f fs.FS) { staticFiles = f }

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method", "不支持的请求方法")
		return
	}
	ui := s.opts.UI
	if ui == nil {
		ui = staticFiles
	}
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
	if rel == "" || rel == "." {
		rel = "index.html"
	}
	// Only serve known static asset extensions; directories are not listed.
	if path.Ext(rel) == "" {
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
	if strings.HasSuffix(rel, ".html") {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	} else if strings.HasSuffix(rel, ".js") || strings.HasSuffix(rel, ".mjs") {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	} else if strings.HasSuffix(rel, ".css") {
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	} else {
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

func (s *Server) handleTTSSpeak(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text  string  `json:"text"`
		Speed float64 `json:"speed"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	data, meta, err := s.svc.SpeakSnippet(r.Context(), req.Text, req.Speed)
	if err != nil {
		var ttsErr *service.TTSError
		if errors.As(err, &ttsErr) {
			status := ttsErr.Status
			if status < 400 || status >= 600 {
				status = http.StatusBadGateway
			}
			writeErr(w, status, ttsErr.Code, ttsErr.Message)
			return
		}
		s.handleServiceErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "audio/wav")
	w.Header().Set("Cache-Control", "private, max-age=3600")
	if meta.Backend != "" {
		w.Header().Set("X-TTS-Backend", meta.Backend)
	}
	if meta.Voice != "" {
		w.Header().Set("X-TTS-Voice", meta.Voice)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (s *Server) handleLookup(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text    string `json:"text"`
		Context string `json:"context"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		s.handleServiceErr(w, err)
		return
	}
	res, err := s.svc.Lookup(r.Context(), req.Text, req.Context)
	if err != nil {
		s.handleServiceErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
