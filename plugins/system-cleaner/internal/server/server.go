package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/diagnostics"
	"linuxwebtool.local/system-cleaner/internal/dockerclient"
	"linuxwebtool.local/system-cleaner/internal/model"
	"linuxwebtool.local/system-cleaner/internal/monitor"
	"linuxwebtool.local/system-cleaner/internal/notify"
	"linuxwebtool.local/system-cleaner/internal/planner"
	"linuxwebtool.local/system-cleaner/internal/rules"
	"linuxwebtool.local/system-cleaner/internal/scanner"
	"linuxwebtool.local/system-cleaner/internal/store"
)

// Options configures the HTTP server.
type Options struct {
	UIDir        string
	Secret       string
	Detector     *capabilities.Detector
	DockerClient *dockerclient.Client
	Scanner      *scanner.Engine
	Planner      *planner.Planner
	Store        *store.Store
	Notifier     *notify.Client
	Monitor      *monitor.Monitor
}

// Server exposes the system-cleaner REST API and static console UI.
type Server struct {
	opts     Options
	mux      *http.ServeMux
	handler  http.Handler
	tasks    *scanner.TaskManager
	scanMu   sync.Mutex
	scanning bool

	dockerAuditMu            sync.Mutex
	dockerAuditInFlight      chan struct{}
	dockerAuditCache         model.DockerAudit
	dockerAuditCachedAt      time.Time
	dockerAuditCacheWithVols bool
}

// New constructs a Server.
func New(opts Options) *Server {
	if opts.UIDir == "" {
		opts.UIDir = "ui"
	}
	if opts.DockerClient == nil {
		opts.DockerClient = dockerclient.NewClient("")
	}
	if opts.Notifier == nil {
		opts.Notifier = notify.NewClient()
	}
	if opts.Detector == nil {
		opts.Detector = capabilities.NewDetector(opts.DockerClient, opts.Notifier.Configured)
	}
	if opts.Scanner == nil {
		opts.Scanner = scanner.NewEngine(opts.Detector)
	}
	if opts.Planner == nil {
		opts.Planner = planner.NewPlanner()
	}
	s := &Server{opts: opts, mux: http.NewServeMux()}
	s.tasks = scanner.NewTaskManager(opts.Scanner, func(rep model.ScanReport) {
		if opts.Store != nil {
			_ = opts.Store.SaveScan(rep)
		}
	})
	s.registerRoutes()
	s.handler = s.middleware(s.mux)
	return s
}

// Handler returns the root http.Handler.
func (s *Server) Handler() http.Handler { return s.handler }

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/capabilities", s.handleCapabilities)
	s.mux.HandleFunc("GET /api/runtime/diagnostics", s.handleRuntimeDiagnostics)
	s.mux.HandleFunc("GET /api/rules", s.handleGetRules)
	s.mux.HandleFunc("PUT /api/rules", s.handleSaveRules)
	s.mux.HandleFunc("POST /api/scans", s.handleRunScan)
	s.mux.HandleFunc("POST /api/scans/start", s.handleStartScan)
	s.mux.HandleFunc("GET /api/scans/latest", s.handleLatestScan)
	s.mux.HandleFunc("GET /api/scans/{id}", s.handleGetScan)
	s.mux.HandleFunc("GET /api/scans/{id}/events", s.handleScanEvents)
	s.mux.HandleFunc("POST /api/scans/{id}/cancel", s.handleCancelScan)
	s.mux.HandleFunc("POST /api/duplicates/scan", s.handleDuplicatesScan)
	s.mux.HandleFunc("GET /api/docker/audit", s.handleDockerAudit)
	s.mux.HandleFunc("POST /api/docker/prune", s.handleDockerPrune)
	s.mux.HandleFunc("POST /api/plans", s.handleCreatePlan)
	s.mux.HandleFunc("POST /api/plans/{id}/apply", s.handleApplyPlan)
	s.mux.HandleFunc("GET /api/history", s.handleHistory)
	s.mux.HandleFunc("GET /api/monitor", s.handleGetMonitor)
	s.mux.HandleFunc("PUT /api/monitor", s.handleUpdateMonitor)
	s.mux.HandleFunc("POST /api/monitor/run-now", s.handleMonitorRunNow)
	s.mux.HandleFunc("POST /api/alerts/test", s.handleAlertTest)
	s.mux.HandleFunc("/", s.handleStaticUI)
}

func (s *Server) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.URL.Path != "/health" && strings.HasPrefix(r.URL.Path, "/api/") && s.opts.Secret != "" {
			got := r.Header.Get("X-LWT-Internal-Secret")
			if subtle.ConstantTimeCompare([]byte(got), []byte(s.opts.Secret)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) currentRules() []model.Rule {
	var ov []model.RuleOverride
	if s.opts.Store != nil {
		ov = s.opts.Store.LoadRuleOverrides()
	}
	return rules.MergeOverrides(rules.DefaultRules(), ov)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"plugin":  "system-cleaner",
		"version": "0.1.0",
		"time":    time.Now(),
	})
}

func (s *Server) handleCapabilities(w http.ResponseWriter, r *http.Request) {
	force := r.URL.Query().Get("force") == "true"
	writeJSON(w, http.StatusOK, s.opts.Detector.Detect(force))
}

func (s *Server) handleRuntimeDiagnostics(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, diagnostics.Collect())
}

func (s *Server) handleGetRules(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"rules": s.currentRules()})
}

func (s *Server) handleSaveRules(w http.ResponseWriter, r *http.Request) {
	if s.opts.Store == nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "store unavailable"})
		return
	}
	var req struct {
		Overrides []model.RuleOverride `json:"overrides"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	if err := s.opts.Store.SaveRuleOverrides(req.Overrides); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rules": s.currentRules()})
}

func (s *Server) handleRunScan(w http.ResponseWriter, r *http.Request) {
	s.scanMu.Lock()
	if s.scanning {
		s.scanMu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]string{"error": "已有扫描任务正在执行，请稍候"})
		return
	}
	s.scanning = true
	s.scanMu.Unlock()
	defer func() {
		s.scanMu.Lock()
		s.scanning = false
		s.scanMu.Unlock()
	}()

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	rep := s.opts.Scanner.Run(ctx, s.currentRules())
	if s.opts.Store != nil {
		_ = s.opts.Store.SaveScan(rep)
	}
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleLatestScan(w http.ResponseWriter, _ *http.Request) {
	if s.opts.Store == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no scan yet"})
		return
	}
	rep, ok := s.opts.Store.LatestScan()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "尚未执行过扫描"})
		return
	}
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleStartScan(w http.ResponseWriter, _ *http.Request) {
	prog, err := s.tasks.Start(context.Background(), s.currentRules())
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "progress": prog})
		return
	}
	writeJSON(w, http.StatusAccepted, prog)
}

func (s *Server) handleGetScan(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if view, ok := s.tasks.Get(id); ok {
		writeJSON(w, http.StatusOK, view)
		return
	}
	if s.opts.Store != nil {
		if rep, ok := s.opts.Store.LatestScan(); ok && rep.ID == id {
			writeJSON(w, http.StatusOK, model.ScanTaskView{
				Progress: model.ScanProgress{
					ScanID:        rep.ID,
					Status:        rep.Status,
					FindingsSoFar: len(rep.Findings),
					Percent:       100,
					ElapsedMs:     rep.DurationMs,
				},
				Report: rep,
			})
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "扫描任务不存在: " + id})
}

func (s *Server) handleScanEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "streaming unsupported"})
		return
	}
	ch, initial, exists, done := s.tasks.Subscribe(id)
	if !exists {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "扫描任务不存在"})
		return
	}
	defer s.tasks.Unsubscribe(id, ch)

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	sendSSE(w, flusher, initial.Status, initial)
	if done {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case p, open := <-ch:
			if !open {
				return
			}
			sendSSE(w, flusher, p.Status, p)
		}
	}
}

func (s *Server) handleCancelScan(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	exists, cancelled := s.tasks.Cancel(id)
	if !exists {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "扫描任务不存在"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"scanId": id, "cancelled": cancelled})
}

func (s *Server) handleDuplicatesScan(w http.ResponseWriter, r *http.Request) {
	var req model.DuplicateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	writeJSON(w, http.StatusOK, scanner.FindDuplicates(ctx, req))
}

func (s *Server) handleAlertTest(w http.ResponseWriter, r *http.Request) {
	if s.opts.Notifier == nil || !s.opts.Notifier.Configured() {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "未检测到 notify-center 宿主互调环境"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	err := s.opts.Notifier.Send(ctx, "system-cleaner 测试告警", "这是一条手动触发的测试通知，用于验证与 notify-center 的联动。", "info", "system-cleaner-test-alert", []string{"disk", "test"})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "message": "已发送测试通知到 notify-center"})
}

func sendSSE(w http.ResponseWriter, f http.Flusher, event string, payload any) {
	if event == "" {
		event = "progress"
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b)
	f.Flush()
}

func (s *Server) handleDockerAudit(w http.ResponseWriter, r *http.Request) {
	includeVolumes := r.URL.Query().Get("includeVolumes") == "true"
	refresh := r.URL.Query().Get("refresh") == "true"
	const cacheTTL = 120 * time.Second

	for {
		s.dockerAuditMu.Lock()
		if !refresh && !s.dockerAuditCachedAt.IsZero() && time.Since(s.dockerAuditCachedAt) < cacheTTL && (!includeVolumes || s.dockerAuditCacheWithVols) {
			cached := s.dockerAuditCache
			s.dockerAuditMu.Unlock()
			writeJSON(w, http.StatusOK, cached)
			return
		}
		if ch := s.dockerAuditInFlight; ch != nil {
			s.dockerAuditMu.Unlock()
			select {
			case <-ch:
				refresh = false
				continue
			case <-r.Context().Done():
				writeJSON(w, http.StatusGatewayTimeout, model.DockerAudit{Error: "docker audit cancelled"})
				return
			}
		}
		ch := make(chan struct{})
		s.dockerAuditInFlight = ch
		s.dockerAuditMu.Unlock()

		timeout := 10 * time.Second
		if includeVolumes {
			timeout = 25 * time.Second
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		res := s.opts.DockerClient.AuditDiskUsageWithOptions(ctx, includeVolumes)
		cancel()

		s.dockerAuditMu.Lock()
		if res.Error == "" {
			s.dockerAuditCache = res
			s.dockerAuditCachedAt = time.Now()
			s.dockerAuditCacheWithVols = includeVolumes
		}
		s.dockerAuditInFlight = nil
		close(ch)
		s.dockerAuditMu.Unlock()
		writeJSON(w, http.StatusOK, res)
		return
	}
}

func (s *Server) handleDockerPrune(w http.ResponseWriter, r *http.Request) {
	var req model.DockerPruneRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	started := time.Now()
	res, err := s.opts.DockerClient.Prune(ctx, req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if s.opts.Store != nil {
		_ = s.opts.Store.AppendAudit(model.AuditEntry{
			ID:             fmt.Sprintf("audit-%d", started.UnixNano()),
			Kind:           "docker_prune",
			StartedAt:      started,
			FinishedAt:     res.ExecutedAt,
			TotalReclaimed: res.SpaceReclaimed,
			Succeeded:      1,
			Items: []model.ApplyItemResult{{
				Path:           "docker:" + res.Target,
				Action:         "docker_prune",
				OK:             true,
				ReclaimedBytes: res.SpaceReclaimed,
				FilesRemoved:   res.ItemsDeleted,
			}},
			Note: res.Message,
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCreatePlan(w http.ResponseWriter, r *http.Request) {
	if s.opts.Store == nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "store unavailable"})
		return
	}
	var req struct {
		FindingIDs []string `json:"findingIds"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	scan, ok := s.opts.Store.LatestScan()
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请先执行扫描"})
		return
	}
	plan, err := s.opts.Planner.CreatePlan(*scan, req.FindingIDs)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, plan)
}

func (s *Server) handleApplyPlan(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		ArgsHash        string `json:"argsHash"`
		ConfirmAccepted bool   `json:"confirmAccepted"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	entry, err := s.opts.Planner.Apply(id, req.ArgsHash, req.ConfirmAccepted)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if s.opts.Store != nil {
		_ = s.opts.Store.AppendAudit(entry)
	}
	writeJSON(w, http.StatusOK, entry)
}

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	limit := 30
	if l := r.URL.Query().Get("limit"); l != "" {
		if n, err := strconv.Atoi(l); err == nil && n > 0 && n <= 200 {
			limit = n
		}
	}
	var items []model.AuditEntry
	if s.opts.Store != nil {
		items = s.opts.Store.ListAudits(limit)
	}
	if items == nil {
		items = []model.AuditEntry{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleGetMonitor(w http.ResponseWriter, _ *http.Request) {
	if s.opts.Monitor == nil {
		writeJSON(w, http.StatusOK, model.MonitorStatus{Config: monitor.DefaultConfig()})
		return
	}
	writeJSON(w, http.StatusOK, s.opts.Monitor.Status())
}

func (s *Server) handleUpdateMonitor(w http.ResponseWriter, r *http.Request) {
	if s.opts.Monitor == nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "monitor unavailable"})
		return
	}
	var cfg model.MonitorConfig
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&cfg); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	st, err := s.opts.Monitor.Update(cfg)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleMonitorRunNow(w http.ResponseWriter, r *http.Request) {
	if s.opts.Monitor == nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "monitor unavailable"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	writeJSON(w, http.StatusOK, s.opts.Monitor.RunCheckOnce(ctx))
}

func (s *Server) handleStaticUI(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(filepath.Clean("/"+r.URL.Path), "/")
	if rel == "" || rel == "." {
		rel = "index.html"
	}
	full := filepath.Join(s.opts.UIDir, rel)
	if !strings.HasPrefix(filepath.Clean(full), filepath.Clean(s.opts.UIDir)) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if fi, err := os.Stat(full); err != nil || fi.IsDir() {
		full = filepath.Join(s.opts.UIDir, "index.html")
	}
	http.ServeFile(w, r, full)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
