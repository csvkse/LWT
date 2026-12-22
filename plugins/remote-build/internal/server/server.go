package server

import (
	"crypto/rand"
	"encoding/hex"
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

	"github.com/coder/websocket"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/notify"
	"linuxwebtool.local/remote-build/internal/packer"
	"linuxwebtool.local/remote-build/internal/runner"
	"linuxwebtool.local/remote-build/internal/store"
	"linuxwebtool.local/remote-build/internal/wrapper"
)

// Server exposes REST API, SSE streaming, and the Vanilla ESM UI.
type Server struct {
	store    *store.Store
	runner   *runner.Manager
	notifier *notify.Client
	uiDir    string
	mux      *http.ServeMux
}

// New creates the HTTP server handler.
func New(st *store.Store, rn *runner.Manager, nt *notify.Client, uiDir string) *Server {
	s := &Server{
		store:    st,
		runner:   rn,
		notifier: nt,
		uiDir:    uiDir,
		mux:      http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler { return s.mux }

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/capabilities", s.handleCapabilities)
	s.mux.HandleFunc("GET /api/baselines", s.handleListBaselines)

	// Host broker discovery (safe DTOs without credentials)
	s.mux.HandleFunc("GET /api/broker/remote-hosts", s.handleBrokerRemoteHosts)
	s.mux.HandleFunc("GET /api/broker/nodes", s.handleBrokerNodes)

	// Hosts CRUD + Probe + GC
	s.mux.HandleFunc("GET /api/hosts", s.handleListHosts)
	s.mux.HandleFunc("POST /api/hosts", s.handleUpsertHost)
	s.mux.HandleFunc("PUT /api/hosts/{id}", s.handleUpsertHost)
	s.mux.HandleFunc("DELETE /api/hosts/{id}", s.handleDeleteHost)
	s.mux.HandleFunc("POST /api/hosts/{id}/probe", s.handleProbeHost)
	s.mux.HandleFunc("POST /api/hosts/{id}/gc", s.handleGCHost)
	s.mux.HandleFunc("POST /api/hosts/{id}/reset-fingerprint", s.handleResetFingerprint)

	// Projects CRUD + Watch toggle
	s.mux.HandleFunc("GET /api/projects", s.handleListProjects)
	s.mux.HandleFunc("POST /api/projects", s.handleUpsertProject)
	s.mux.HandleFunc("PUT /api/projects/{id}", s.handleUpsertProject)
	s.mux.HandleFunc("DELETE /api/projects/{id}", s.handleDeleteProject)
	s.mux.HandleFunc("GET /api/watch/status", s.handleWatchStatus)
	s.mux.HandleFunc("POST /api/watch/{projectId}/toggle", s.handleWatchToggle)

	// Builds: plan (Dry-Run), start, list, get, stream (SSE), cancel, rerun, artifacts, diagnose
	s.mux.HandleFunc("POST /api/builds/plan", s.handlePlanBuild)
	s.mux.HandleFunc("POST /api/builds/git-patch", s.handleGitPatchBuild)
	s.mux.HandleFunc("POST /api/builds/direct-tar", s.handleDirectTarBuild)
	s.mux.HandleFunc("POST /api/builds", s.handleStartBuild)
	s.mux.HandleFunc("GET /api/builds", s.handleListBuilds)
	s.mux.HandleFunc("GET /api/builds/{id}", s.handleGetBuild)
	s.mux.HandleFunc("GET /api/builds/{id}/digest", s.handleGetBuildDigest)
	s.mux.HandleFunc("GET /api/builds/{id}/audit", s.handleGetBuildAudit)
	s.mux.HandleFunc("GET /api/builds/{id}/wait", s.handleWaitBuild)
	s.mux.HandleFunc("GET /api/builds/{id}/events", s.handleGetBuildEvents)
	s.mux.HandleFunc("GET /api/builds/{id}/stream", s.handleStreamBuild)
	s.mux.HandleFunc("POST /api/builds/{id}/cancel", s.handleCancelBuild)
	s.mux.HandleFunc("POST /api/builds/{id}/rerun", s.handleRerunBuild)
	s.mux.HandleFunc("POST /api/builds/{id}/pin", s.handlePinBuild)
	s.mux.HandleFunc("POST /api/builds/{id}/exec/prepare", s.handlePrepareExecOnArtifact)
	s.mux.HandleFunc("POST /api/builds/{id}/exec", s.handleExecOnArtifact)
	s.mux.HandleFunc("POST /api/builds/{id}/debug", s.handleStartDebug)
	s.mux.HandleFunc("GET /api/debug/sessions", s.handleListDebugSessions)
	s.mux.HandleFunc("GET /api/debug/sessions/{sid}", s.handleGetDebugSession)
	s.mux.HandleFunc("POST /api/debug/sessions/{sid}/stop", s.handleStopDebugSession)
	s.mux.HandleFunc("GET /api/debug/sessions/{sid}/ws", s.handleDebugWebSocket)
	s.mux.HandleFunc("GET /api/builds/{id}/artifacts", s.handleListArtifacts)
	s.mux.HandleFunc("GET /api/builds/{id}/artifacts/{name}", s.handleDownloadArtifact)
	s.mux.HandleFunc("POST /api/builds/{id}/diagnose", s.handleDiagnoseBuild)

	// Static UI console
	if s.uiDir != "" {
		fs := http.FileServer(http.Dir(s.uiDir))
		s.mux.Handle("/", fs)
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
		"plugin": "remote-build",
		"time":   time.Now().UTC(),
	})
}

func (s *Server) handleCapabilities(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.runner.DetectCapabilities())
}

func (s *Server) handleListBaselines(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.store.ListBaselines())
}

func (s *Server) handleBrokerRemoteHosts(w http.ResponseWriter, r *http.Request) {
	s.proxyBrokerGET(w, r, "/api/PluginHostBroker/RemoteHosts")
}

func (s *Server) handleBrokerNodes(w http.ResponseWriter, r *http.Request) {
	s.proxyBrokerGET(w, r, "/api/PluginHostBroker/Nodes")
}

func (s *Server) proxyBrokerGET(w http.ResponseWriter, r *http.Request, path string) {
	if !s.notifier.Configured() {
		writeJSON(w, http.StatusOK, []any{})
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, s.notifier.HostBaseURL()+path, nil)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	req.Header.Set("X-LWT-Internal-Secret", s.notifier.Secret())
	client := &http.Client{Timeout: 8 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(resp.Body, 1<<20))
}

func (s *Server) handleListHosts(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.store.ListHosts())
}

func (s *Server) handleUpsertHost(w http.ResponseWriter, r *http.Request) {
	var req model.HostUpsertRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效: "+err.Error())
		return
	}
	h := req.HostConfig
	if pid := r.PathValue("id"); pid != "" {
		h.ID = pid
	}
	if strings.TrimSpace(h.ID) == "" {
		h.ID = shortID("host")
	}
	if strings.TrimSpace(h.Name) == "" {
		writeError(w, http.StatusBadRequest, "主机名称不能为空")
		return
	}
	if h.Backend == "" {
		h.Backend = model.BackendSSHCLI
	}
	if h.Port <= 0 || h.Port > 65535 {
		h.Port = 22
	}
	if h.RemoteBaseDir == "" {
		h.RemoteBaseDir = "/var/lib/lwt-build"
	}
	if err := wrapper.ValidateRemoteBaseDir(h.RemoteBaseDir); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if h.MinFreeDiskMB <= 0 {
		h.MinFreeDiskMB = 2048
	}
	if h.MaxConcurrentBuilds <= 0 {
		h.MaxConcurrentBuilds = 2
	}
	if h.KeepLastN <= 0 {
		h.KeepLastN = 5
	}
	if h.MaxAgeDays <= 0 {
		h.MaxAgeDays = 7
	}
	if req.Secret != "" {
		enc, err := s.store.EncryptSecret(req.Secret)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "加密凭据失败: "+err.Error())
			return
		}
		h.EncryptedSecret = enc
		s.runner.Scrubber().Register(req.Secret)
	}
	if err := s.store.UpsertHost(h); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	saved, _ := s.store.GetHost(h.ID)
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteHost(w http.ResponseWriter, r *http.Request) {
	if !s.store.DeleteHost(r.PathValue("id")) {
		writeError(w, http.StatusNotFound, "主机不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleProbeHost(w http.ResponseWriter, r *http.Request) {
	h, ok := s.store.GetHost(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "主机不存在")
		return
	}
	writeJSON(w, http.StatusOK, s.runner.ProbeHost(r.Context(), h))
}

func (s *Server) handleGCHost(w http.ResponseWriter, r *http.Request) {
	h, ok := s.store.GetHost(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "主机不存在")
		return
	}
	dryRun := strings.EqualFold(r.URL.Query().Get("dryRun"), "true") || r.URL.Query().Get("dryRun") == "1"
	writeJSON(w, http.StatusOK, s.runner.RunGC(r.Context(), h, dryRun))
}

func (s *Server) handleListProjects(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.store.ListProjects())
}

func (s *Server) handleUpsertProject(w http.ResponseWriter, r *http.Request) {
	var p model.ProjectConfig
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&p); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效: "+err.Error())
		return
	}
	if pid := r.PathValue("id"); pid != "" {
		p.ID = pid
	}
	if strings.TrimSpace(p.ID) == "" {
		p.ID = shortID("proj")
	}
	if strings.TrimSpace(p.Name) == "" || strings.TrimSpace(p.HostID) == "" || strings.TrimSpace(p.BuildCommand) == "" {
		writeError(w, http.StatusBadRequest, "name / hostId / buildCommand 均为必填")
		return
	}
	if p.SourceMode != model.SourceModeDirectTar && strings.TrimSpace(p.GitRepoURL) == "" && strings.TrimSpace(p.LocalSourceDir) == "" {
		writeError(w, http.StatusBadRequest, "Git 模式下必须配置 gitRepoUrl 或有效的本地 Git 仓库 localSourceDir（无 Git 可显式选择 sourceMode=direct_tar）")
		return
	}
	if p.SourceMode == "" {
		if strings.TrimSpace(p.GitRepoURL) != "" {
			p.SourceMode = model.SourceModeGitRemote
		} else {
			p.SourceMode = model.SourceModeGitBundle
		}
	}
	if p.IgnoreMode == "" {
		p.IgnoreMode = model.IgnoreGitAndRules
	}
	if p.CachePreset == "" {
		p.CachePreset = model.CacheNone
	}
	if p.ArtifactPolicy == "" {
		p.ArtifactPolicy = model.ArtifactRemoteOnly
	}
	if p.TimeoutSec <= 0 {
		p.TimeoutSec = 1800
	}
	if p.SilenceTimeoutSec <= 0 {
		p.SilenceTimeoutSec = 600
	}
	if p.WatchDebounceMs <= 0 {
		p.WatchDebounceMs = 3000
	}
	if err := s.store.UpsertProject(p); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	saved, _ := s.store.GetProject(p.ID)
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteProject(w http.ResponseWriter, r *http.Request) {
	if !s.store.DeleteProject(r.PathValue("id")) {
		writeError(w, http.StatusNotFound, "项目不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleWatchStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.runner.WatchStatuses())
}

func (s *Server) handleWatchToggle(w http.ResponseWriter, r *http.Request) {
	p, ok := s.store.GetProject(r.PathValue("projectId"))
	if !ok {
		writeError(w, http.StatusNotFound, "项目不存在")
		return
	}
	var body struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效")
		return
	}
	p.WatchEnabled = body.Enabled
	if err := s.store.UpsertProject(p); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func (s *Server) handlePlanBuild(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ProjectID string               `json:"projectId"`
		Project   *model.ProjectConfig `json:"project"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效: "+err.Error())
		return
	}
	var proj model.ProjectConfig
	var ok bool
	if body.Project != nil {
		proj = *body.Project
	} else {
		proj, ok = s.store.GetProject(body.ProjectID)
		if !ok {
			writeError(w, http.StatusNotFound, "项目不存在")
			return
		}
	}
	host, hok := s.store.GetHost(proj.HostID)
	if !hok {
		host = model.HostConfig{ID: proj.HostID, RemoteBaseDir: "/var/lib/lwt-build"}
	}
	prep, err := packer.BuildPlan(r.Context(), proj, host)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, prep.Plan)
}

func (s *Server) handleGitPatchBuild(w http.ResponseWriter, r *http.Request) {
	var req model.GitPatchBuildRequest
	// Cap patch payload at 16 MiB (Git diffs + small untracked files stay well under Kestrel 30 MiB default).
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效或补丁超过 16 MiB 上限: "+err.Error())
		return
	}
	job, err := s.runner.StartGitPatchBuild(req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.WaitSeconds > 0 {
		digest, werr := s.runner.WaitForJob(r.Context(), job.ID, time.Duration(req.WaitSeconds)*time.Second)
		if werr != nil && digest.JobID == "" {
			writeError(w, http.StatusInternalServerError, werr.Error())
			return
		}
		writeJSON(w, http.StatusOK, digest)
		return
	}
	writeJSON(w, http.StatusAccepted, job)
}

func (s *Server) handleDirectTarBuild(w http.ResponseWriter, r *http.Request) {
	var req model.DirectTarBuildRequest
	// Cap JSON envelope at 24 MiB (16 MiB raw tar.gz base64-encoded is ~21.3 MiB).
	if err := json.NewDecoder(io.LimitReader(r.Body, 24<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效或归档超过 16 MiB 上限: "+err.Error())
		return
	}
	job, err := s.runner.StartDirectTarBuild(req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.WaitSeconds > 0 {
		digest, werr := s.runner.WaitForJob(r.Context(), job.ID, time.Duration(req.WaitSeconds)*time.Second)
		if werr != nil && digest.JobID == "" {
			writeError(w, http.StatusInternalServerError, werr.Error())
			return
		}
		writeJSON(w, http.StatusOK, digest)
		return
	}
	writeJSON(w, http.StatusAccepted, job)
}

func (s *Server) handleStartBuild(w http.ResponseWriter, r *http.Request) {
	var req model.StartBuildRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效: "+err.Error())
		return
	}
	if req.TriggeredBy == "" {
		req.TriggeredBy = "manual"
	}
	job, err := s.runner.StartBuildWithOptions(req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.WaitSeconds > 0 {
		digest, werr := s.runner.WaitForJob(r.Context(), job.ID, time.Duration(req.WaitSeconds)*time.Second)
		if werr != nil && digest.JobID == "" {
			writeError(w, http.StatusInternalServerError, werr.Error())
			return
		}
		writeJSON(w, http.StatusOK, digest)
		return
	}
	writeJSON(w, http.StatusAccepted, job)
}

func (s *Server) handleGetBuildDigest(w http.ResponseWriter, r *http.Request) {
	j, ok := s.store.GetJob(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "构建任务不存在")
		return
	}
	writeJSON(w, http.StatusOK, s.runner.BuildDigest(j, false))
}

func (s *Server) handleGetBuildAudit(w http.ResponseWriter, r *http.Request) {
	rec, err := s.store.LoadBuildAudit(r.PathValue("id"))
	if err != nil || rec == nil {
		writeError(w, http.StatusNotFound, "审计记录不存在")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleWaitBuild(w http.ResponseWriter, r *http.Request) {
	timeoutSec := 60
	if qs := r.URL.Query().Get("timeoutSec"); qs != "" {
		if n, err := strconv.Atoi(qs); err == nil && n > 0 {
			timeoutSec = n
		}
	}
	digest, err := s.runner.WaitForJob(r.Context(), r.PathValue("id"), time.Duration(timeoutSec)*time.Second)
	if err != nil && digest.JobID == "" {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, digest)
}

func (s *Server) handlePinBuild(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Pinned bool   `json:"pinned"`
		Note   string `json:"note"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效")
		return
	}
	j, err := s.runner.SetJobPinned(r.PathValue("id"), body.Pinned, body.Note)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, j)
}

func (s *Server) handleResetFingerprint(w http.ResponseWriter, r *http.Request) {
	h, ok := s.store.GetHost(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "主机不存在")
		return
	}
	h.HostKeyFingerprint = ""
	if err := s.store.UpsertHost(h); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, h)
}

func (s *Server) handlePrepareExecOnArtifact(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Command string `json:"command"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效")
		return
	}
	res, err := s.runner.PrepareArtifactExec(r.Context(), r.PathValue("id"), body.Command)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleExecOnArtifact(w http.ResponseWriter, r *http.Request) {
	var req model.ArtifactExecRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效: "+err.Error())
		return
	}
	rec, err := s.runner.ExecOnArtifact(r.Context(), r.PathValue("id"), req)
	if err != nil {
		if errors.Is(err, runner.ErrConfirmRequired) {
			writeJSON(w, http.StatusPreconditionRequired, map[string]any{
				"error":           err.Error(),
				"prepareEndpoint": fmt.Sprintf("/api/builds/%s/exec/prepare", r.PathValue("id")),
			})
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleStartDebug(w http.ResponseWriter, r *http.Request) {
	var req model.StartDebugRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求 JSON 无效: "+err.Error())
		return
	}
	sess, err := s.runner.StartDebugSession(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleListDebugSessions(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.runner.ListDebugSessions())
}

func (s *Server) handleGetDebugSession(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.runner.GetDebugSession(r.PathValue("sid"))
	if !ok {
		writeError(w, http.StatusNotFound, "调试会话不存在")
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleStopDebugSession(w http.ResponseWriter, r *http.Request) {
	sess, err := s.runner.StopDebugSession(r.Context(), r.PathValue("sid"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleDebugWebSocket(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("sid")
	tcpConn, _, err := s.runner.DialDebugSession(r.Context(), sid)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	defer tcpConn.Close()

	wsConn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: false})
	if err != nil {
		return
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "closed")

	ctx := r.Context()
	done := make(chan struct{}, 2)
	go func() {
		defer func() { done <- struct{}{} }()
		buf := make([]byte, 32*1024)
		for {
			n, rerr := tcpConn.Read(buf)
			if n > 0 {
				s.runner.TouchDebugSession(sid)
				if werr := wsConn.Write(ctx, websocket.MessageBinary, buf[:n]); werr != nil {
					return
				}
			}
			if rerr != nil {
				return
			}
		}
	}()
	go func() {
		defer func() { done <- struct{}{} }()
		for {
			_, data, rerr := wsConn.Read(ctx)
			if rerr != nil {
				return
			}
			s.runner.TouchDebugSession(sid)
			if _, werr := tcpConn.Write(data); werr != nil {
				return
			}
		}
	}()
	<-done
}

func (s *Server) handleListBuilds(w http.ResponseWriter, r *http.Request) {
	projectID := r.URL.Query().Get("projectId")
	limit := 50
	if ls := r.URL.Query().Get("limit"); ls != "" {
		if n, err := strconv.Atoi(ls); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	writeJSON(w, http.StatusOK, s.store.ListJobs(projectID, limit))
}

func (s *Server) handleGetBuild(w http.ResponseWriter, r *http.Request) {
	j, ok := s.store.GetJob(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "构建任务不存在")
		return
	}
	writeJSON(w, http.StatusOK, j)
}

func (s *Server) handleStreamBuild(w http.ResponseWriter, r *http.Request) {
	jobID := r.PathValue("id")
	job, ok := s.store.GetJob(jobID)
	if !ok {
		writeError(w, http.StatusNotFound, "构建任务不存在")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "当前连接不支持 SSE 流式传输")
		return
	}

	var afterSeq int64
	if le := r.Header.Get("Last-Event-ID"); le != "" {
		afterSeq, _ = strconv.ParseInt(strings.TrimSpace(le), 10, 64)
	} else if qs := r.URL.Query().Get("afterSeq"); qs != "" {
		afterSeq, _ = strconv.ParseInt(strings.TrimSpace(qs), 10, 64)
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// Subscribe BEFORE replaying disk log so no events are missed across the boundary.
	ch, unsub := s.runner.Subscribe(jobID)
	defer unsub()

	sendEvent := func(ev model.BuildEvent) bool {
		data, err := json.Marshal(ev)
		if err != nil {
			return true
		}
		if _, err := fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, ev.Type, data); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	replayed := s.store.ReadEventsAfter(jobID, afterSeq, 5000)
	for _, ev := range replayed {
		if ev.Seq > afterSeq {
			afterSeq = ev.Seq
		}
		if !sendEvent(ev) {
			return
		}
	}
	if model.IsTerminalState(job.State) {
		return
	}

	// Keepalive every 15s (well below YARP default 100s ActivityTimeout).
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			if ev.Seq <= afterSeq {
				continue
			}
			afterSeq = ev.Seq
			if !sendEvent(ev) {
				return
			}
			if ev.Type == "done" {
				return
			}
		}
	}
}

func (s *Server) handleCancelBuild(w http.ResponseWriter, r *http.Request) {
	j, err := s.runner.CancelBuild(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, j)
}

func (s *Server) handleRerunBuild(w http.ResponseWriter, r *http.Request) {
	prev, ok := s.store.GetJob(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "构建任务不存在")
		return
	}
	j, err := s.runner.StartBuild(prev.ProjectID, "rerun:"+prev.ID, false)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, j)
}

func (s *Server) handleListArtifacts(w http.ResponseWriter, r *http.Request) {
	j, ok := s.store.GetJob(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "构建任务不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"artifactPolicy": j.ArtifactPolicy,
		"remoteDir":      j.RemoteJobDir + "/out",
		"artifacts":      j.Artifacts,
	})
}

func (s *Server) handleGetBuildEvents(w http.ResponseWriter, r *http.Request) {
	jobID := r.PathValue("id")
	job, ok := s.store.GetJob(jobID)
	if !ok {
		writeError(w, http.StatusNotFound, "构建任务不存在")
		return
	}
	var afterSeq int64
	if qs := r.URL.Query().Get("afterSeq"); qs != "" {
		afterSeq, _ = strconv.ParseInt(strings.TrimSpace(qs), 10, 64)
	}
	limit := 200
	if ls := r.URL.Query().Get("limit"); ls != "" {
		if n, err := strconv.Atoi(ls); err == nil && n > 0 && n <= 2000 {
			limit = n
		}
	}
	errorsOnly := strings.EqualFold(r.URL.Query().Get("errorsOnly"), "true") || r.URL.Query().Get("errorsOnly") == "1"
	events := s.store.ReadEventsAfter(jobID, afterSeq, limit)
	if errorsOnly {
		filtered := make([]model.BuildEvent, 0, len(events))
		for _, ev := range events {
			if ev.Stream == "stderr" || ev.Type == "anomaly" || ev.Type == "done" ||
				strings.Contains(strings.ToLower(ev.Line), "error") || strings.Contains(strings.ToLower(ev.Line), "fail") {
				filtered = append(filtered, ev)
			}
		}
		events = filtered
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"jobId":   job.ID,
		"state":   job.State,
		"lastSeq": job.LastSeq,
		"events":  events,
	})
}

func (s *Server) handleDownloadArtifact(w http.ResponseWriter, r *http.Request) {
	jobID := r.PathValue("id")
	name := r.PathValue("name")
	_, _, target, err := s.runner.ValidateArtifact(jobID, name)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filepath.Base(target.Name)))
	if target.Size > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(target.Size, 10))
	}
	if _, err := s.runner.DownloadArtifact(r.Context(), jobID, target.Name, w); err != nil {
		// Response headers may already be committed if partial bytes streamed; log only if nothing sent.
		if w.Header().Get("Content-Length") == "" {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Del("Content-Disposition")
			writeError(w, http.StatusBadGateway, err.Error())
		}
	}
}

func (s *Server) handleDiagnoseBuild(w http.ResponseWriter, r *http.Request) {
	j, err := s.runner.RequestAIDiagnosis(r.Context(), r.PathValue("id"))
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"job":   j,
			"error": err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": j})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

func shortID(prefix string) string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return prefix + "-" + hex.EncodeToString(b)
}

func init() {
	_ = os.Getenv // keep os import clean if extended
}
