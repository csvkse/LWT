package server

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/capabilities"
	"linuxwebtool.local/net-doctor/internal/dockerprobe"
	"linuxwebtool.local/net-doctor/internal/lan"
	"linuxwebtool.local/net-doctor/internal/model"
	"linuxwebtool.local/net-doctor/internal/notify"
	"linuxwebtool.local/net-doctor/internal/probe"
	"linuxwebtool.local/net-doctor/internal/proxy"
	"linuxwebtool.local/net-doctor/internal/scheduler"
	"linuxwebtool.local/net-doctor/internal/store"
	"linuxwebtool.local/net-doctor/internal/sysnet"
)

// Options configures the HTTP server.
type Options struct {
	UIDir    string
	Secret   string
	Detector *capabilities.Detector
	Store    *store.Store
	Engine   *probe.Engine
	Notifier *notify.Client
	Monitor  *scheduler.Monitor
}

// Server serves the net-doctor REST API and static console UI.
type Server struct {
	opts    Options
	mux     *http.ServeMux
	handler http.Handler
}

// New creates a configured Server.
func New(opts Options) *Server {
	if opts.UIDir == "" {
		opts.UIDir = "ui"
	}
	if opts.Detector == nil {
		opts.Detector = capabilities.NewDetector()
	}
	if opts.Notifier == nil {
		opts.Notifier = notify.NewClient()
	}
	if opts.Engine == nil {
		opts.Engine = probe.NewEngine(opts.Detector, opts.Store, opts.Notifier)
	}
	s := &Server{
		opts: opts,
		mux:  http.NewServeMux(),
	}
	s.registerRoutes()
	s.handler = s.middleware(s.mux)
	return s
}

// Handler returns the root http.Handler.
func (s *Server) Handler() http.Handler {
	return s.handler
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/capabilities", s.handleCapabilities)
	s.mux.HandleFunc("GET /api/defaults", s.handleDefaults)
	s.mux.HandleFunc("GET /api/forwarder/routes", s.handleForwarderRoutes)
	s.mux.HandleFunc("GET /api/lan", s.handleLAN)
	s.mux.HandleFunc("GET /api/sysnet", s.handleSysNet)
	s.mux.HandleFunc("GET /api/monitor", s.handleGetMonitor)
	s.mux.HandleFunc("PUT /api/monitor", s.handleUpdateMonitor)
	s.mux.HandleFunc("POST /api/monitor/run-now", s.handleMonitorRunNow)
	s.mux.HandleFunc("GET /api/docker/inventory", s.handleDockerInventory)
	s.mux.HandleFunc("POST /api/privileged/probe", s.handlePrivilegedProbe)
	s.mux.HandleFunc("POST /api/diagnose", s.handleDiagnose)
	s.mux.HandleFunc("GET /api/history", s.handleHistory)
	s.mux.HandleFunc("GET /api/baselines", s.handleGetBaselines)
	s.mux.HandleFunc("DELETE /api/baselines", s.handleResetBaselines)
	s.mux.HandleFunc("POST /api/baselines/shared-mac", s.handleSetSharedMAC)
	s.mux.HandleFunc("DELETE /api/baselines/shared-mac", s.handleDeleteSharedMAC)
	s.mux.HandleFunc("POST /api/alerts/test", s.handleAlertTest)
	s.mux.HandleFunc("/", s.handleStatic)
}

func (s *Server) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-LWT-Internal-Secret")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusOK)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") && s.opts.Secret != "" {
			got := r.Header.Get("X-LWT-Internal-Secret")
			authType := r.Header.Get("X-LWT-Auth-Type")
			if authType != "AdminSession" && subtle.ConstantTimeCompare([]byte(got), []byte(s.opts.Secret)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":         "ok",
		"service":        "net-doctor",
		"time":           time.Now().UTC().Format(time.RFC3339),
		"notifyReady":    s.opts.Notifier != nil && s.opts.Notifier.Configured(),
	})
}

func (s *Server) handleCapabilities(w http.ResponseWriter, r *http.Request) {
	force := r.URL.Query().Get("refresh") == "1"
	writeJSON(w, http.StatusOK, s.opts.Detector.Detect(force))
}

func (s *Server) handleDefaults(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"routes":  proxy.DefaultRoutes(),
		"targets": probe.DefaultTargets,
	})
}

func (s *Server) handleForwarderRoutes(w http.ResponseWriter, r *http.Request) {
	routes, err := proxy.DiscoverForwarderRoutes(r.Context())
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"available": false,
			"routes":    []model.RouteSpec{},
			"message":   err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"available": true,
		"routes":    routes,
	})
}

func (s *Server) handleLAN(w http.ResponseWriter, r *http.Request) {
	caps := s.opts.Detector.Detect(false)
	useHost := r.URL.Query().Get("hostNs") == "1"
	runNmap := r.URL.Query().Get("nmap") == "1"
	baseline := s.opts.Store.GetBaseline()
	rep := lan.Inspect(r.Context(), caps, useHost, runNmap, baseline.GatewayMACs)
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleDockerInventory(w http.ResponseWriter, r *http.Request) {
	caps := s.opts.Detector.Detect(false)
	if !caps.DockerHostProbeReady {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "docker.sock 不可用，拒绝执行特权 Docker 网络盘点"})
		return
	}
	inv := dockerprobe.NewClient(dockerprobe.DefaultSocketPath).Inventory(r.Context())
	writeJSON(w, http.StatusOK, inv)
}

func (s *Server) handlePrivilegedProbe(w http.ResponseWriter, r *http.Request) {
	caps := s.opts.Detector.Detect(true)
	if !caps.PrivilegedAvailable {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": caps.PrivilegedReason})
		return
	}
	var opts model.PrivilegedOptions
	if r.Body != nil {
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&opts)
	}
	rep, err := s.opts.Engine.RunPrivileged(r.Context(), opts)
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, probe.ErrPrivilegedUnavailable) {
			code = http.StatusForbidden
		}
		writeJSON(w, code, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleSysNet(w http.ResponseWriter, r *http.Request) {
	caps := s.opts.Detector.Detect(false)
	scope := "container"
	if !caps.IsContainer {
		scope = "host"
	}
	rep := sysnet.Collect(r.Context(), scope, 1500*time.Millisecond)
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleGetMonitor(w http.ResponseWriter, _ *http.Request) {
	if s.opts.Monitor == nil {
		writeJSON(w, http.StatusOK, model.MonitorStatus{Config: scheduler.DefaultConfig()})
		return
	}
	writeJSON(w, http.StatusOK, s.opts.Monitor.Status())
}

func (s *Server) handleUpdateMonitor(w http.ResponseWriter, r *http.Request) {
	if s.opts.Monitor == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "monitor not initialized"})
		return
	}
	var cfg model.MonitorConfig
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&cfg); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	st, err := s.opts.Monitor.UpdateConfig(cfg)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleMonitorRunNow(w http.ResponseWriter, r *http.Request) {
	if s.opts.Monitor == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "monitor not initialized"})
		return
	}
	rep := s.opts.Monitor.RunOnce(r.Context())
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleDiagnose(w http.ResponseWriter, r *http.Request) {
	var req model.DiagnoseRequest
	req.IncludeLAN = true
	req.IncludeDNS = true
	req.IncludeMLKEM = true
	req.IncludeSysNet = true
	if r.Body != nil {
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req)
	}
	if req.PrivilegedMode {
		caps := s.opts.Detector.Detect(true)
		if !caps.PrivilegedAvailable {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": caps.PrivilegedReason})
			return
		}
	}
	rep := s.opts.Engine.Run(r.Context(), req)
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			limit = n
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": s.opts.Store.History(limit),
	})
}

func (s *Server) handleGetBaselines(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.opts.Store.GetBaseline())
}

func (s *Server) handleResetBaselines(w http.ResponseWriter, _ *http.Request) {
	if err := s.opts.Store.ResetBaseline(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "reset"})
}

func (s *Server) handleSetSharedMAC(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MAC  string `json:"mac"`
		Note string `json:"note"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil || strings.TrimSpace(body.MAC) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid mac"})
		return
	}
	if err := s.opts.Store.SetTrustedSharedMAC(body.MAC, body.Note); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, s.opts.Store.GetBaseline())
}

func (s *Server) handleDeleteSharedMAC(w http.ResponseWriter, r *http.Request) {
	mac := strings.TrimSpace(r.URL.Query().Get("mac"))
	if mac == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing mac query param"})
		return
	}
	if err := s.opts.Store.DeleteTrustedSharedMAC(mac); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, s.opts.Store.GetBaseline())
}

func (s *Server) handleAlertTest(w http.ResponseWriter, r *http.Request) {
	if err := s.opts.Notifier.Send(r.Context(), "[net-doctor] 测试告警", "网络诊断插件告警链路连通正常。", "info", "net-doctor-selftest", []string{"net-doctor", "selftest"}); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "sent"})
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	clean := filepath.Clean(strings.TrimPrefix(r.URL.Path, "/"))
	if clean == "." || clean == "" {
		clean = "index.html"
	}
	if strings.Contains(clean, "..") {
		http.NotFound(w, r)
		return
	}
	full := filepath.Join(s.opts.UIDir, clean)
	if info, err := os.Stat(full); err != nil || info.IsDir() {
		full = filepath.Join(s.opts.UIDir, "index.html")
	}
	http.ServeFile(w, r, full)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
