package runner

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/remote-build/internal/anomaly"
	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/notify"
	"linuxwebtool.local/remote-build/internal/packer"
	"linuxwebtool.local/remote-build/internal/parser"
	"linuxwebtool.local/remote-build/internal/store"
	"linuxwebtool.local/remote-build/internal/transport"
	"linuxwebtool.local/remote-build/internal/wrapper"
)

// Manager orchestrates build execution, SSE event fan-out, cancellation, reconciliation, and watch mode.
type Manager struct {
	store    *store.Store
	notifier *notify.Client
	scrubber *anomaly.Scrubber

	mu          sync.Mutex
	subscribers map[string]map[chan model.BuildEvent]struct{}
	projLocks   map[string]*sync.Mutex
	hostSems    map[string]chan struct{}
	cancels     map[string]context.CancelFunc
	watchState  map[string]*watchEntry

	bgCtx    context.Context
	bgCancel context.CancelFunc
}

type watchEntry struct {
	lastHash     string
	lastTrigger  *time.Time
	triggerCount int
	pendingSince time.Time
	pendingHash  string
}

// New creates a build runner Manager and registers env secrets with the scrubber.
func New(st *store.Store, nt *notify.Client) *Manager {
	sc := anomaly.NewScrubber()
	// Automatically register sensitive env vars so they never leak to logs or alerts.
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i > 0 {
			k, v := kv[:i], kv[i+1:]
			ku := strings.ToUpper(k)
			if strings.Contains(ku, "SECRET") || strings.Contains(ku, "TOKEN") ||
				strings.Contains(ku, "PASSWORD") || strings.Contains(ku, "API_KEY") ||
				strings.Contains(ku, "PRIVATE_KEY") {
				sc.Register(v)
			}
		}
	}
	bgCtx, bgCancel := context.WithCancel(context.Background())
	return &Manager{
		store:       st,
		notifier:    nt,
		scrubber:    sc,
		subscribers: make(map[string]map[chan model.BuildEvent]struct{}),
		projLocks:   make(map[string]*sync.Mutex),
		hostSems:    make(map[string]chan struct{}),
		cancels:     make(map[string]context.CancelFunc),
		watchState:  make(map[string]*watchEntry),
		bgCtx:       bgCtx,
		bgCancel:    bgCancel,
	}
}

// Start launches reconciliation of any in-flight detached remote jobs, watch loop, and debug TTL reaper.
func (m *Manager) Start() {
	go m.reconcileInFlightJobs()
	go m.watchLoop()
	go m.debugReaperLoop()
}

// Stop halts background loops (does NOT kill detached remote builds).
func (m *Manager) Stop() {
	m.bgCancel()
}

// Scrubber returns the shared secret scrubber.
func (m *Manager) Scrubber() *anomaly.Scrubber { return m.scrubber }

// Subscribe registers a live SSE subscriber channel for a job.
func (m *Manager) Subscribe(jobID string) (chan model.BuildEvent, func()) {
	ch := make(chan model.BuildEvent, 128)
	m.mu.Lock()
	if m.subscribers[jobID] == nil {
		m.subscribers[jobID] = make(map[chan model.BuildEvent]struct{})
	}
	m.subscribers[jobID][ch] = struct{}{}
	m.mu.Unlock()
	return ch, func() {
		m.mu.Lock()
		if set := m.subscribers[jobID]; set != nil {
			delete(set, ch)
			if len(set) == 0 {
				delete(m.subscribers, jobID)
			}
		}
		m.mu.Unlock()
		close(ch)
	}
}

func (m *Manager) emit(job *model.BuildJob, ev model.BuildEvent) {
	job.LastSeq++
	ev.Seq = job.LastSeq
	if ev.Time.IsZero() {
		ev.Time = time.Now().UTC()
	}
	if ev.Stream != "" && ev.Line != "" {
		ev.Line = m.scrubber.Scrub(ev.Line)
	}
	_ = m.store.AppendEvent(job.ID, ev)
	_ = m.store.SaveJob(*job)

	m.mu.Lock()
	subs := m.subscribers[job.ID]
	for ch := range subs {
		select {
		case ch <- ev:
		default:
			// Backpressure guard: drop oldest only for slow browser clients; disk log stays intact.
		}
	}
	m.mu.Unlock()
}

// DetectCapabilities inspects local binaries and host interop availability.
func (m *Manager) DetectCapabilities() model.Capabilities {
	tools := make(map[string]string)
	for _, spec := range []struct {
		name string
		args []string
	}{
		{"git", []string{"--version"}},
		{"ssh", []string{"-V"}},
		{"tar", []string{"--version"}},
		{"gzip", []string{"--version"}},
		{"zstd", []string{"--version"}},
		{"rsync", []string{"--version"}},
	} {
		if path, err := exec.LookPath(spec.name); err == nil {
			tctx, tcancel := context.WithTimeout(context.Background(), 5*time.Second)
			out, _ := exec.CommandContext(tctx, path, spec.args...).CombinedOutput()
			tcancel()
			line := strings.TrimSpace(strings.Split(string(out), "\n")[0])
			if line == "" {
				line = path
			}
			tools[spec.name] = line
		}
	}
	return model.Capabilities{
		Tools:             tools,
		NotifyConfigured:  m.notifier.Configured(),
		HostBrokerEnabled: m.notifier.Configured(),
		SupportedBackends: []string{
			model.BackendSSHCLI,
			model.BackendSSHNative,
			model.BackendHostBroker,
			model.BackendManagedNode,
		},
		StateDir:  m.store.StateDir(),
		CheckedAt: time.Now().UTC(),
	}
}

// ProbeHost checks connectivity, OS/arch, disk headroom, and installed toolchains on a remote host.
func (m *Manager) ProbeHost(ctx context.Context, host model.HostConfig) model.HostProbeResult {
	start := time.Now()
	res := model.HostProbeResult{
		HostID:        host.ID,
		HostName:      host.Name,
		Backend:       host.Backend,
		RemoteBaseDir: host.RemoteBaseDir,
		Tools:         make(map[string]string),
		CheckedAt:     time.Now().UTC(),
	}
	if err := wrapper.ValidateRemoteBaseDir(host.RemoteBaseDir); err != nil {
		res.Error = err.Error()
		return res
	}
	tr, err := transport.Resolve(host, m.store, m.notifier)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	pCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	out, err := tr.Exec(pCtx, wrapper.PreflightScript(host.RemoteBaseDir))
	res.ElapsedMs = time.Since(start).Milliseconds()
	res.HostFingerprint = tr.HostFingerprint()
	if err != nil || out.ExitCode != 0 {
		msg := strings.TrimSpace(out.Stderr)
		if err != nil {
			msg = strings.TrimSpace(err.Error() + " " + msg)
		}
		if msg == "" {
			msg = fmt.Sprintf("预检退出码 %d", out.ExitCode)
		}
		res.Error = m.scrubber.Scrub(msg)
		return res
	}
	res.Reachable = true
	for _, line := range strings.Split(anomaly.SanitizeANSI(out.Stdout), "\n") {
		line = strings.TrimSpace(line)
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch k {
		case "OS":
			res.OS = v
		case "OS_ID":
			res.OsID = v
		case "ARCH":
			res.Arch = v
		case "LIBC":
			res.Libc = v
		case "ANDROID_SDK":
			res.AndroidSDK = v
		case "CPU":
			res.CPUCores, _ = strconv.Atoi(v)
		case "MEM_TOTAL_MB":
			res.MemTotalMB, _ = strconv.ParseInt(v, 10, 64)
		case "MEM_AVAIL_MB":
			res.MemAvailMB, _ = strconv.ParseInt(v, 10, 64)
		case "DISK_TOTAL_MB":
			res.DiskTotalMB, _ = strconv.ParseInt(v, 10, 64)
		case "DISK_FREE_MB":
			res.DiskFreeMB, _ = strconv.ParseInt(v, 10, 64)
		case "DISK_USED_PCT":
			res.DiskUsedPct, _ = strconv.Atoi(v)
		case "DOCKER_DAEMON_OK":
			res.DockerDaemonOK = v == "1"
		case "DOCKER_DAEMON_ERR":
			res.DockerDaemonError = v
		case "DOCKER_ROOTLESS":
			res.DockerRootless = v == "1"
		case "DOCKER_BUILDX":
			res.DockerBuildx = v
		case "DOCKER_BUILDKIT_GC":
			res.DockerBuildKitGC = v == "1"
		case "DOCKER_DISK_SUMMARY":
			res.DockerDiskSummary = v
		default:
			if strings.HasPrefix(k, "TOOL_") {
				res.Tools[strings.TrimPrefix(k, "TOOL_")] = v
			}
		}
	}
	return res
}

// RunGC executes remote workspace cleanup (or dry-run preview).
func (m *Manager) RunGC(ctx context.Context, host model.HostConfig, dryRun bool) model.GcResult {
	res := model.GcResult{
		HostID:     host.ID,
		HostName:   host.Name,
		DryRun:     dryRun,
		ExecutedAt: time.Now().UTC(),
	}
	if err := wrapper.ValidateRemoteBaseDir(host.RemoteBaseDir); err != nil {
		res.Error = err.Error()
		return res
	}
	tr, err := transport.Resolve(host, m.store, m.notifier)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	pinnedIDs := make([]string, 0)
	for _, j := range m.store.ListJobs("", 500) {
		if j.Pinned && j.HostID == host.ID {
			pinnedIDs = append(pinnedIDs, j.ID)
		}
	}
	gcCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	out, err := tr.Exec(gcCtx, wrapper.GcScriptWithDocker(host.RemoteBaseDir, host.KeepLastN, host.MaxAgeDays, dryRun, wrapper.DockerGcOptions{
		Enabled:       host.DockerGcEnabled,
		KeepStorageMB: host.DockerKeepStorageMB,
		PruneDangling: host.DockerPruneDangling,
		PinnedJobIDs:  pinnedIDs,
	}))
	res.Output = anomaly.SanitizeANSI(m.scrubber.Scrub(strings.TrimSpace(out.Stdout + "\n" + out.Stderr)))
	if err != nil || out.ExitCode != 0 {
		if err != nil {
			res.Error = m.scrubber.Scrub(err.Error())
		} else {
			res.Error = fmt.Sprintf("GC 退出码 %d", out.ExitCode)
		}
		return res
	}
	res.Success = true
	for _, line := range strings.Split(out.Stdout, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "GC_REMOVED":
			res.RemovedJobs, _ = strconv.Atoi(v)
		case "GC_RECLAIMED_MB":
			res.ReclaimedMB, _ = strconv.ParseInt(v, 10, 64)
		case "GC_DISK_FREE_MB":
			res.DiskFreeMB, _ = strconv.ParseInt(v, 10, 64)
		case "GC_DOCKER_PRUNED":
			res.DockerPruned = v == "1"
		case "GC_DOCKER_DANGLING":
			res.DockerDanglingCnt, _ = strconv.Atoi(v)
		}
	}
	return res
}

// StartBuild queues and launches an asynchronous remote build job.
func (m *Manager) StartBuild(projectID, triggeredBy string, cleanCache bool) (model.BuildJob, error) {
	return m.StartBuildWithOptions(model.StartBuildRequest{
		ProjectID:   projectID,
		TriggeredBy: triggeredBy,
		CleanCache:  cleanCache,
	})
}

// StartBuildWithOptions supports Agent idempotencyKey deduplication.
func (m *Manager) StartBuildWithOptions(req model.StartBuildRequest) (model.BuildJob, error) {
	projectID := req.ProjectID
	triggeredBy := req.TriggeredBy
	if triggeredBy == "" {
		triggeredBy = "manual"
	}
	cleanCache := req.CleanCache
	idemKey := strings.TrimSpace(req.IdempotencyKey)
	if idemKey != "" {
		for _, existing := range m.store.ListJobs(projectID, 200) {
			if existing.IdempotencyKey == idemKey {
				return existing, nil
			}
		}
	}

	proj, ok := m.store.GetProject(projectID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("项目不存在: %s", projectID)
	}
	host, ok := m.store.GetHost(proj.HostID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("关联的远端主机不存在: %s", proj.HostID)
	}
	if err := wrapper.ValidateRemoteBaseDir(host.RemoteBaseDir); err != nil {
		return model.BuildJob{}, err
	}
	if strings.TrimSpace(proj.BuildCommand) == "" {
		return model.BuildJob{}, fmt.Errorf("项目构建命令 buildCommand 不能为空")
	}
	if strings.TrimSpace(req.GitRef) != "" {
		proj.GitRef = strings.TrimSpace(req.GitRef)
	}

	jobID := newJobID()
	wsDir := strings.TrimRight(host.RemoteBaseDir, "/") + "/" + sanitizeID(proj.ID)
	artifactPolicy := proj.ArtifactPolicy
	if artifactPolicy == "" {
		artifactPolicy = model.ArtifactRemoteOnly
	}
	job := model.BuildJob{
		ID:                 jobID,
		ProjectID:          proj.ID,
		ProjectName:        proj.Name,
		HostID:             host.ID,
		HostName:           host.Name,
		Backend:            host.Backend,
		State:              model.StateQueued,
		Phase:              model.StateQueued,
		ArtifactPolicy:     artifactPolicy,
		RemoteWorkspaceDir: wsDir,
		RemoteJobDir:       wsDir + "/jobs/" + jobID,
		DurationByPhase:    make(map[string]int64),
		TriggeredBy:        triggeredBy,
		IdempotencyKey:     idemKey,
		BuildCommand:       proj.BuildCommand,
		TestCommand:        proj.TestCommand,
		CreatedAt:          time.Now().UTC(),
	}
	if err := m.store.SaveJob(job); err != nil {
		return model.BuildJob{}, err
	}
	m.emit(&job, model.BuildEvent{
		Type:   "state",
		State:  model.StateQueued,
		Phase:  model.StateQueued,
		Stream: "sys",
		Line:   fmt.Sprintf("任务 %s 已入队 (host=%s, backend=%s, artifactPolicy=%s)", job.ID, host.Name, host.Backend, artifactPolicy),
	})

	ctx, cancel := context.WithCancel(m.bgCtx)
	m.mu.Lock()
	m.cancels[job.ID] = cancel
	m.mu.Unlock()

	go m.executeJob(ctx, job.ID, proj, host, cleanCache)
	return job, nil
}

// CancelBuild marks a job cancelled and terminates the remote process group.
func (m *Manager) CancelBuild(ctx context.Context, jobID string) (model.BuildJob, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("构建任务不存在: %s", jobID)
	}
	if model.IsTerminalState(job.State) {
		return job, nil
	}
	job.CancelRequested = true
	_ = m.store.SaveJob(job)

	m.mu.Lock()
	if cancel, exists := m.cancels[jobID]; exists {
		cancel()
	}
	m.mu.Unlock()

	if host, hok := m.store.GetHost(job.HostID); hok && job.RemoteJobDir != "" {
		if tr, err := transport.Resolve(host, m.store, m.notifier); err == nil {
			grace := 5
			if wrapper.IsDockerBuildCommand(job.BuildCommand) {
				grace = 12
			}
			cCtx, cCancel := context.WithTimeout(ctx, time.Duration(grace+15)*time.Second)
			_, _ = tr.Exec(cCtx, wrapper.CancelScriptWithJobID(job.RemoteJobDir, job.ID, grace))
			cCancel()
		}
	}

	now := time.Now().UTC()
	job.State = model.StateCancelled
	job.Phase = model.StateCancelled
	job.ErrorClass = model.AnomalyCancelledByUser
	job.ErrorSummary = "用户主动取消了本次构建任务"
	job.FinishedAt = &now
	if job.StartedAt != nil {
		job.TotalElapsedMs = now.Sub(*job.StartedAt).Milliseconds()
	}
	m.emit(&job, model.BuildEvent{
		Type:       "done",
		State:      job.State,
		Phase:      job.Phase,
		Stream:     "sys",
		Line:       "构建已取消，远端进程组已发送 SIGTERM/SIGKILL",
		ErrorClass: job.ErrorClass,
	})
	return job, nil
}

// RequestAIDiagnosis triggers an optional P2 AI root-cause diagnosis on scrubbed failure logs.
func (m *Manager) RequestAIDiagnosis(ctx context.Context, jobID string) (model.BuildJob, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("构建任务不存在: %s", jobID)
	}
	if !model.IsTerminalState(job.State) || job.State == model.StateSucceeded {
		return job, fmt.Errorf("仅对失败/超时的构建任务支持 AI 根因诊断")
	}
	summary := strings.Join(append(append([]string{}, job.RootCauseLines...), job.TailLines...), "\n")
	scrubbed := m.scrubber.Scrub(anomaly.SanitizeANSI(summary))
	if len(scrubbed) > 6000 {
		scrubbed = scrubbed[:6000]
	}
	job.AIDiagnosisStatus = "running"
	_ = m.store.SaveJob(job)

	dCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	diag, err := m.notifier.RequestAIDiagnosis(dCtx, job.ProjectName, job.ErrorClass, scrubbed)
	if err != nil {
		job.AIDiagnosisStatus = "unavailable"
		job.AIDiagnosis = err.Error()
		_ = m.store.SaveJob(job)
		return job, err
	}
	job.AIDiagnosisStatus = "done"
	job.AIDiagnosis = m.scrubber.Scrub(diag)
	_ = m.store.SaveJob(job)
	return job, nil
}

// ValidateArtifact verifies job, artifact name safety, and host presence before sending download headers.
func (m *Manager) ValidateArtifact(jobID, name string) (model.BuildJob, model.HostConfig, model.ArtifactEntry, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.BuildJob{}, model.HostConfig{}, model.ArtifactEntry{}, fmt.Errorf("构建任务不存在")
	}
	cleanName := filepath.Base(strings.TrimSpace(name))
	if cleanName == "" || cleanName == "." || cleanName == ".." || strings.Contains(name, "/") || strings.Contains(name, "\\") {
		return model.BuildJob{}, model.HostConfig{}, model.ArtifactEntry{}, fmt.Errorf("非法产物名称")
	}
	var target *model.ArtifactEntry
	for i := range job.Artifacts {
		if job.Artifacts[i].Name == cleanName {
			target = &job.Artifacts[i]
			break
		}
	}
	if target == nil {
		return model.BuildJob{}, model.HostConfig{}, model.ArtifactEntry{}, fmt.Errorf("产物不存在: %s", cleanName)
	}
	host, ok := m.store.GetHost(job.HostID)
	if !ok {
		return model.BuildJob{}, model.HostConfig{}, model.ArtifactEntry{}, fmt.Errorf("远端主机不存在")
	}
	return job, host, *target, nil
}

// DownloadArtifact streams a single verified artifact from the remote job out/ dir.
func (m *Manager) DownloadArtifact(ctx context.Context, jobID, name string, w io.Writer) (model.ArtifactEntry, error) {
	job, host, target, err := m.ValidateArtifact(jobID, name)
	if err != nil {
		return model.ArtifactEntry{}, err
	}
	tr, err := transport.Resolve(host, m.store, m.notifier)
	if err != nil {
		return model.ArtifactEntry{}, err
	}
	remoteFile := job.RemoteJobDir + "/out/" + target.Name
	if err := tr.DownloadFile(ctx, remoteFile, w); err != nil {
		return model.ArtifactEntry{}, err
	}
	return target, nil
}

var gitCommitHexPat = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)

// StartGitPatchBuild launches a Git-backed build by applying a WIP binary patch (and optional
// sensitive-filtered untracked files) on top of baseCommit — zero garbage WIP commits.
func (m *Manager) StartGitPatchBuild(req model.GitPatchBuildRequest) (model.BuildJob, error) {
	baseCommit := strings.TrimSpace(req.BaseCommit)
	if !gitCommitHexPat.MatchString(baseCommit) {
		return model.BuildJob{}, fmt.Errorf("baseCommit 必须是有效的 Git commit SHA (7~40 位十六进制)")
	}
	idemKey := strings.TrimSpace(req.IdempotencyKey)
	if idemKey != "" {
		for _, existing := range m.store.ListJobs(req.ProjectID, 200) {
			if existing.IdempotencyKey == idemKey {
				return existing, nil
			}
		}
	}
	proj, ok := m.store.GetProject(req.ProjectID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("项目不存在: %s", req.ProjectID)
	}
	host, ok := m.store.GetHost(proj.HostID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("关联的远端主机不存在: %s", proj.HostID)
	}
	if err := wrapper.ValidateRemoteBaseDir(host.RemoteBaseDir); err != nil {
		return model.BuildJob{}, err
	}
	var patchBytes, untrackedBytes []byte
	var err error
	if req.PatchBase64 != "" {
		patchBytes, err = base64.StdEncoding.DecodeString(req.PatchBase64)
		if err != nil {
			return model.BuildJob{}, fmt.Errorf("patchBase64 解码失败: %w", err)
		}
	}
	if req.UntrackedTarGzB64 != "" {
		untrackedBytes, err = base64.StdEncoding.DecodeString(req.UntrackedTarGzB64)
		if err != nil {
			return model.BuildJob{}, fmt.Errorf("untrackedTarGzBase64 解码失败: %w", err)
		}
	}

	triggeredBy := req.TriggeredBy
	if triggeredBy == "" {
		triggeredBy = "git-patch"
	}
	jobID := newJobID()
	wsDir := strings.TrimRight(host.RemoteBaseDir, "/") + "/" + sanitizeID(proj.ID)
	artifactPolicy := proj.ArtifactPolicy
	if artifactPolicy == "" {
		artifactPolicy = model.ArtifactRemoteOnly
	}
	job := model.BuildJob{
		ID:                 jobID,
		ProjectID:          proj.ID,
		ProjectName:        proj.Name,
		HostID:             host.ID,
		HostName:           host.Name,
		Backend:            host.Backend,
		State:              model.StateQueued,
		Phase:              model.StateQueued,
		GitCommit:          baseCommit,
		GitBranch:          req.GitBranch,
		GitDirty:           len(patchBytes) > 0 || len(untrackedBytes) > 0,
		ArtifactPolicy:     artifactPolicy,
		RemoteWorkspaceDir: wsDir,
		RemoteJobDir:       wsDir + "/jobs/" + jobID,
		DurationByPhase:    make(map[string]int64),
		TriggeredBy:        triggeredBy,
		IdempotencyKey:     idemKey,
		BuildCommand:       proj.BuildCommand,
		TestCommand:        proj.TestCommand,
		CreatedAt:          time.Now().UTC(),
	}
	if err := m.store.SaveJob(job); err != nil {
		return model.BuildJob{}, err
	}
	m.emit(&job, model.BuildEvent{
		Type:   "state",
		State:  model.StateQueued,
		Phase:  model.StateQueued,
		Stream: "sys",
		Line:   fmt.Sprintf("Git Patch 构建已入队 (base=%s, patch=%dB, untracked=%dB)", baseCommit, len(patchBytes), len(untrackedBytes)),
	})

	ctx, cancel := context.WithCancel(m.bgCtx)
	m.mu.Lock()
	m.cancels[job.ID] = cancel
	m.mu.Unlock()
	go m.executeJobWithPatch(ctx, job.ID, proj, host, false, &patchPayload{
		baseCommit:     baseCommit,
		patchBytes:     patchBytes,
		untrackedBytes: untrackedBytes,
	})
	return job, nil
}

// StartDirectTarBuild launches an opt-in non-Git one-way tar.gz build.
func (m *Manager) StartDirectTarBuild(req model.DirectTarBuildRequest) (model.BuildJob, error) {
	if strings.TrimSpace(req.ProjectID) == "" {
		return model.BuildJob{}, fmt.Errorf("projectId 必填")
	}
	if strings.TrimSpace(req.TarGzBase64) == "" {
		return model.BuildJob{}, fmt.Errorf("tarGzBase64 必填")
	}
	idemKey := strings.TrimSpace(req.IdempotencyKey)
	if idemKey != "" {
		for _, existing := range m.store.ListJobs(req.ProjectID, 100) {
			if existing.IdempotencyKey == idemKey {
				return existing, nil
			}
		}
	}
	proj, ok := m.store.GetProject(req.ProjectID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("项目不存在: %s", req.ProjectID)
	}
	host, ok := m.store.GetHost(proj.HostID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("关联的远端主机不存在: %s", proj.HostID)
	}
	if err := wrapper.ValidateRemoteBaseDir(host.RemoteBaseDir); err != nil {
		return model.BuildJob{}, err
	}
	archiveBytes, err := base64.StdEncoding.DecodeString(req.TarGzBase64)
	if err != nil {
		return model.BuildJob{}, fmt.Errorf("tarGzBase64 解码失败: %w", err)
	}
	if len(archiveBytes) == 0 {
		return model.BuildJob{}, fmt.Errorf("tarGzBase64 解码后为空")
	}
	if len(archiveBytes) > packer.MaxDirectTarArchiveBytes {
		return model.BuildJob{}, fmt.Errorf("direct_tar 压缩包超过上限 (%d MiB)", packer.MaxDirectTarArchiveBytes>>20)
	}

	triggeredBy := req.TriggeredBy
	if triggeredBy == "" {
		triggeredBy = "direct-tar"
	}
	jobID := newJobID()
	wsDir := strings.TrimRight(host.RemoteBaseDir, "/") + "/" + sanitizeID(proj.ID)
	artifactPolicy := proj.ArtifactPolicy
	if artifactPolicy == "" {
		artifactPolicy = model.ArtifactRemoteOnly
	}
	digest := strings.TrimSpace(req.SourceDigest)
	job := model.BuildJob{
		ID:                 jobID,
		ProjectID:          proj.ID,
		ProjectName:        proj.Name,
		HostID:             host.ID,
		HostName:           host.Name,
		Backend:            host.Backend,
		State:              model.StateQueued,
		Phase:              model.StateQueued,
		SourceDigest:       digest,
		SourceTreeHash:     digest,
		SourceFiles:        req.FileCount,
		SourceBytes:        req.TotalBytes,
		ArtifactPolicy:     artifactPolicy,
		RemoteWorkspaceDir: wsDir,
		RemoteJobDir:       wsDir + "/jobs/" + jobID,
		DurationByPhase:    make(map[string]int64),
		TriggeredBy:        triggeredBy,
		IdempotencyKey:     idemKey,
		BuildCommand:       proj.BuildCommand,
		TestCommand:        proj.TestCommand,
		CreatedAt:          time.Now().UTC(),
	}
	if err := m.store.SaveJob(job); err != nil {
		return model.BuildJob{}, err
	}
	m.emit(&job, model.BuildEvent{
		Type:   "state",
		State:  model.StateQueued,
		Phase:  model.StateQueued,
		Stream: "sys",
		Line:   fmt.Sprintf("DirectTar 非 Git 单向构建已入队 (digest=%s, files=%d, archive=%dB)", digest, req.FileCount, len(archiveBytes)),
	})

	ctx, cancel := context.WithCancel(m.bgCtx)
	m.mu.Lock()
	m.cancels[job.ID] = cancel
	m.mu.Unlock()
	go m.executeJobWithPatch(ctx, job.ID, proj, host, false, &patchPayload{
		directTarBytes: archiveBytes,
		sourceDigest:   digest,
	})
	return job, nil
}

type patchPayload struct {
	baseCommit     string
	patchBytes     []byte
	untrackedBytes []byte
	directTarBytes []byte
	sourceDigest   string
}

func (m *Manager) executeJob(ctx context.Context, jobID string, proj model.ProjectConfig, host model.HostConfig, cleanCache bool) {
	m.executeJobWithPatch(ctx, jobID, proj, host, cleanCache, nil)
}

func (m *Manager) executeJobWithPatch(ctx context.Context, jobID string, proj model.ProjectConfig, host model.HostConfig, cleanCache bool, patch *patchPayload) {
	defer func() {
		m.mu.Lock()
		delete(m.cancels, jobID)
		m.mu.Unlock()
	}()

	projLock := m.getProjectLock(host.ID + ":" + proj.ID)
	projLock.Lock()
	defer projLock.Unlock()

	sem := m.getHostSem(host.ID, host.MaxConcurrentBuilds)
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		return
	}

	job, ok := m.store.GetJob(jobID)
	if !ok || job.CancelRequested {
		return
	}
	now := time.Now().UTC()
	job.StartedAt = &now
	job.Phase = model.StatePreflight
	job.State = model.StatePreflight
	job.ProgressPct = 5
	m.emit(&job, model.BuildEvent{Type: "phase", State: job.State, Phase: job.Phase, ProgressPct: 5, Stream: "sys", Line: "开始远端预检 (Preflight)..."})

	var allLines []string
	appendLog := func(stream, line string) {
		allLines = append(allLines, line)
		if len(allLines) > 5000 {
			allLines = allLines[len(allLines)-4000:]
		}
		m.emit(&job, model.BuildEvent{Type: "log", State: job.State, Phase: job.Phase, Stream: stream, Line: line})
	}

	// 1. Preflight
	phaseStart := time.Now()
	probe := m.ProbeHost(ctx, host)
	job.DurationByPhase[model.StatePreflight] = time.Since(phaseStart).Milliseconds()
	if ctx.Err() != nil || job.CancelRequested {
		return
	}
	if !probe.Reachable {
		m.finalizeFailure(&job, proj, host, model.StatePreflight, 1, false, appendLog, "预检失败: "+probe.Error, allLines)
		return
	}
	if host.MinFreeDiskMB > 0 && probe.DiskFreeMB > 0 && probe.DiskFreeMB < host.MinFreeDiskMB {
		msg := fmt.Sprintf("远端磁盘剩余 %d MB 低于阈值 %d MB", probe.DiskFreeMB, host.MinFreeDiskMB)
		allLines = append(allLines, "No space left on device: "+msg)
		m.finalizeFailure(&job, proj, host, model.StatePreflight, 1, false, appendLog, msg, allLines)
		return
	}
	// Hard dependency: Git MUST be installed on the remote build host.
	if probe.Tools["git"] == "" {
		msg := "远程构建强制依赖 Git：远端主机未安装 git CLI，请先安装 git 后重试"
		m.finalizeFailure(&job, proj, host, model.StatePreflight, 1, false, appendLog, msg, allLines)
		return
	}
	// Fail-fast in Preflight when project requires Docker/BuildKit but remote lacks CLI or daemon access.
	if proj.CachePreset == model.CacheDockerBuildKit || wrapper.IsDockerBuildCommand(proj.BuildCommand) {
		if probe.Tools["docker"] == "" {
			msg := "远端主机未安装 docker CLI（如使用精简 managed_node 容器，请切换为宿主机 ssh_cli/ssh_native/host_broker 后端）"
			m.finalizeFailure(&job, proj, host, model.StatePreflight, 1, false, appendLog, msg, allLines)
			return
		}
		if !probe.DockerDaemonOK {
			msg := fmt.Sprintf("远端 Docker Daemon 不可访问: %s（请确认 dockerd 运行且构建账号具备权限，或改用 Rootless Docker）", probe.DockerDaemonError)
			m.finalizeFailure(&job, proj, host, model.StatePreflight, 1, false, appendLog, msg, allLines)
			return
		}
		if !probe.DockerBuildKitGC && !host.DockerGcEnabled {
			appendLog("sys", "⚠ 提示：远端 Docker daemon.json 未配置 BuildKit GC，且当前主机未开启 Docker 缓存回收，建议开启以防磁盘持续上涨")
		}
	}
	// Pin host fingerprint on first successful probe (TOFU).
	if host.HostKeyFingerprint == "" && probe.HostFingerprint != "" {
		host.HostKeyFingerprint = probe.HostFingerprint
		_ = m.store.UpsertHost(host)
	}
	job.ToolchainInfo = formatToolchain(probe)
	appendLog("sys", fmt.Sprintf("预检通过: %s/%s %dC/%dMB 可用磁盘 %dMB (%s)", probe.OS, probe.Arch, probe.CPUCores, probe.MemTotalMB, probe.DiskFreeMB, job.ToolchainInfo))

	tr, err := transport.Resolve(host, m.store, m.notifier)
	if err != nil {
		m.finalizeFailure(&job, proj, host, model.StatePreflight, 1, false, appendLog, err.Error(), allLines)
		return
	}

	// 2. Syncing (Git mandatory: git_patch | git_remote | git_bundle)
	phaseStart = time.Now()
	job.State = model.StateSyncing
	job.Phase = model.StateSyncing
	job.ProgressPct = 15
	m.emit(&job, model.BuildEvent{Type: "phase", State: job.State, Phase: job.Phase, ProgressPct: 15, Stream: "sys", Line: "正在通过 Git 同步源码..."})

	gitToken := ""
	if proj.GitAuthEnvKey != "" {
		if val := os.Getenv(proj.GitAuthEnvKey); val != "" {
			gitToken = val
			m.scrubber.Register(val)
		}
	}

	mode := proj.SourceMode
	if patch != nil && len(patch.directTarBytes) > 0 {
		mode = model.SourceModeDirectTar
	} else if patch != nil {
		mode = model.SourceModeGitPatch
	} else if mode == "" {
		if strings.TrimSpace(proj.GitRepoURL) != "" {
			mode = model.SourceModeGitRemote
		} else {
			mode = model.SourceModeGitBundle
		}
	}

	var syncOut transport.ExecResult
	var syncErr error

	switch mode {
	case model.SourceModeDirectTar:
		var tarBytes []byte
		if patch != nil && len(patch.directTarBytes) > 0 {
			tarBytes = patch.directTarBytes
			if patch.sourceDigest != "" {
				job.SourceDigest = patch.sourceDigest
				job.SourceTreeHash = patch.sourceDigest
			}
		} else {
			res, perr := packer.PackDirectTarGzip(ctx, proj.LocalSourceDir, proj.AllowEnvFiles, proj.ExtraExcludes, proj.RespectDockerIgnore)
			if perr != nil {
				m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, perr.Error(), allLines)
				return
			}
			tarBytes = res.Archive
			job.SourceDigest = res.SourceDigest
			job.SourceTreeHash = res.SourceDigest
			job.SourceFiles = res.FileCount
			job.SourceBytes = res.TotalBytes
			for _, b := range res.BlockedSecrets {
				appendLog("sys", "🔒 已拦截敏感文件: "+b)
			}
			for _, w := range res.Warnings {
				appendLog("sys", "⚠ "+w)
			}
		}
		tarRemote := job.RemoteWorkspaceDir + "/direct-" + job.ID + ".tar.gz"
		var wrapBuf bytes.Buffer
		_ = packer.PackSingleBytesTarGzip("source.tar.gz", tarBytes, &wrapBuf)
		stagingDir := job.RemoteWorkspaceDir + "/staging-" + job.ID
		if uerr := tr.UploadTarGzip(ctx, stagingDir, bytes.NewReader(wrapBuf.Bytes())); uerr != nil {
			m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, "上传 direct_tar 归档失败: "+uerr.Error(), allLines)
			return
		}
		moveAndExtract := fmt.Sprintf("set -eu; mv -f %s/source.tar.gz %s; rm -rf %s\n",
			wrapper.ShellQuote(stagingDir), wrapper.ShellQuote(tarRemote), wrapper.ShellQuote(stagingDir))
		syncOut, syncErr = tr.Exec(ctx, moveAndExtract+wrapper.DirectTarExtractScript(job.RemoteWorkspaceDir, tarRemote))

	case model.SourceModeGitPatch:
		if patch == nil {
			m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, "git_patch 模式需通过 POST /api/builds/git-patch 或 lwt-rb CLI 提交补丁", allLines)
			return
		}
		patchRemote := ""
		untrackedRemote := ""
		if len(patch.patchBytes) > 0 {
			patchRemote = job.RemoteWorkspaceDir + "/patch-" + job.ID + ".diff"
			b64 := base64.StdEncoding.EncodeToString(patch.patchBytes)
			upCmd := fmt.Sprintf("set -e; mkdir -p %s; printf '%%s' %s | base64 -d > %s",
				wrapper.ShellQuote(job.RemoteWorkspaceDir), wrapper.ShellQuote(b64), wrapper.ShellQuote(patchRemote))
			if ur, uerr := tr.Exec(ctx, upCmd); uerr != nil || ur.ExitCode != 0 {
				m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, "上传 git diff 补丁失败: "+ur.Stderr, allLines)
				return
			}
		}
		if len(patch.untrackedBytes) > 0 {
			untrackedRemote = job.RemoteWorkspaceDir + "/untracked-" + job.ID + ".tar.gz"
			b64 := base64.StdEncoding.EncodeToString(patch.untrackedBytes)
			upCmd := fmt.Sprintf("set -e; mkdir -p %s; printf '%%s' %s | base64 -d > %s",
				wrapper.ShellQuote(job.RemoteWorkspaceDir), wrapper.ShellQuote(b64), wrapper.ShellQuote(untrackedRemote))
			if ur, uerr := tr.Exec(ctx, upCmd); uerr != nil || ur.ExitCode != 0 {
				m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, "上传未跟踪文件归档失败: "+ur.Stderr, allLines)
				return
			}
		}
		job.SourceBytes = int64(len(patch.patchBytes) + len(patch.untrackedBytes))
		syncOut, syncErr = tr.Exec(ctx, wrapper.GitApplyPatchScript(job.RemoteWorkspaceDir, proj.GitRepoURL, patch.baseCommit, patchRemote, untrackedRemote, gitToken))

	case model.SourceModeGitRemote:
		if strings.TrimSpace(proj.GitRepoURL) == "" {
			m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, "git_remote 模式必须配置 gitRepoUrl", allLines)
			return
		}
		ref := proj.GitRef
		if strings.TrimSpace(ref) == "" {
			ref = "HEAD"
		}
		syncOut, syncErr = tr.Exec(ctx, wrapper.GitSyncRemoteScript(job.RemoteWorkspaceDir, proj.GitRepoURL, ref, gitToken, proj.GitShallow))

	default: // git_bundle (local Git repo -> bundle + optional WIP patch)
		prep, perr := packer.BuildPlan(ctx, proj, host)
		if perr != nil {
			m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, perr.Error(), allLines)
			return
		}
		job.GitCommit = prep.Plan.GitCommit
		job.GitBranch = prep.Plan.GitBranch
		job.GitDirty = prep.Plan.GitDirty
		job.SourceTreeHash = prep.Plan.SourceTreeHash
		job.SourceFiles = prep.Plan.FileCount
		job.SourceBytes = prep.Plan.TotalBytes
		for _, w := range prep.Plan.Warnings {
			appendLog("sys", "⚠ "+w)
		}

		// Stream pure git bundle of HEAD into remote workspace.
		tmpBundle, terr := os.CreateTemp("", "lwt-rb-bundle-*.bundle")
		if terr != nil {
			m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, "创建本地临时 bundle 失败: "+terr.Error(), allLines)
			return
		}
		bundlePath := tmpBundle.Name()
		_ = tmpBundle.Close()
		defer os.Remove(bundlePath)

		bCmd := exec.CommandContext(ctx, "git", "-C", prep.Plan.LocalSourceDir, "bundle", "create", bundlePath, "HEAD")
		if bout, berr := bCmd.CombinedOutput(); berr != nil {
			m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, fmt.Sprintf("git bundle create 失败: %v %s", berr, string(bout)), allLines)
			return
		}
		bundleBytes, _ := os.ReadFile(bundlePath)
		bundleRemote := job.RemoteWorkspaceDir + "/bundle-" + job.ID + ".bundle"
		var tgzBuf bytes.Buffer
		_ = packer.PackSingleBytesTarGzip("source.bundle", bundleBytes, &tgzBuf)
		stagingDir := job.RemoteWorkspaceDir + "/staging-" + job.ID
		if uerr := tr.UploadTarGzip(ctx, stagingDir, bytes.NewReader(tgzBuf.Bytes())); uerr != nil {
			m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, "上传 git bundle 失败: "+uerr.Error(), allLines)
			return
		}
		moveAndExtract := fmt.Sprintf("set -e; mv -f %s/source.bundle %s; rm -rf %s\n",
			wrapper.ShellQuote(stagingDir), wrapper.ShellQuote(bundleRemote), wrapper.ShellQuote(stagingDir))
		syncOut, syncErr = tr.Exec(ctx, moveAndExtract+wrapper.GitBundleExtractScript(job.RemoteWorkspaceDir, bundleRemote))
	}

	if syncErr != nil || syncOut.ExitCode != 0 {
		msg := fmt.Sprintf("源码同步失败 (mode=%s, exit=%d): %v %s", mode, syncOut.ExitCode, syncErr, strings.TrimSpace(syncOut.Stdout+"\n"+syncOut.Stderr))
		m.finalizeFailure(&job, proj, host, model.StateSyncing, 1, false, appendLog, msg, allLines)
		return
	}
	for _, line := range strings.Split(syncOut.Stdout, "\n") {
		if strings.HasPrefix(line, "GIT_COMMIT=") {
			job.GitCommit = strings.TrimPrefix(strings.TrimSpace(line), "GIT_COMMIT=")
		}
	}
	job.SyncElapsedMs = time.Since(phaseStart).Milliseconds()
	job.DurationByPhase[model.StateSyncing] = job.SyncElapsedMs
	if mode == model.SourceModeDirectTar {
		appendLog("sys", fmt.Sprintf("DirectTar 单向同步完成 (digest=%s, files=%d, 耗时 %dms)", job.SourceDigest, job.SourceFiles, job.SyncElapsedMs))
	} else {
		appendLog("sys", fmt.Sprintf("Git 同步完成 (mode=%s, commit=%s, 耗时 %dms)", mode, job.GitCommit, job.SyncElapsedMs))
	}

	// 3. PreparingEnv (optional clean cache)
	phaseStart = time.Now()
	job.State = model.StatePreparingEnv
	job.Phase = model.StatePreparingEnv
	job.ProgressPct = 30
	m.emit(&job, model.BuildEvent{Type: "phase", State: job.State, Phase: job.Phase, ProgressPct: 30, Stream: "sys", Line: "正在准备构建缓存与环境..."})

	if cleanCache {
		if sr, serr := tr.Exec(ctx, fmt.Sprintf("rm -rf %s && mkdir -p %s", wrapper.ShellQuote(job.RemoteWorkspaceDir+"/cache"), wrapper.ShellQuote(job.RemoteWorkspaceDir+"/cache"))); serr != nil || sr.ExitCode != 0 {
			m.finalizeFailure(&job, proj, host, model.StatePreparingEnv, 1, false, appendLog, "清理 cache 失败", allLines)
			return
		}
	}
	job.DurationByPhase[model.StatePreparingEnv] = time.Since(phaseStart).Milliseconds()

	// Collect env vars & secret env keys from plugin process env (SharedEnvProfiles v2).
	cacheEnv := wrapper.CacheEnvForPreset(proj.CachePreset, job.RemoteWorkspaceDir+"/cache", proj.CustomCacheEnv)
	injectedEnv := make(map[string]string)
	for k, v := range proj.EnvVars {
		injectedEnv[k] = v
	}
	for _, sk := range proj.SecretEnvKeys {
		if val := os.Getenv(sk); val != "" {
			injectedEnv[sk] = val
			m.scrubber.Register(val)
		}
	}

	// 4. Launch detached remote wrapper
	job.State = model.StateBuilding
	job.Phase = model.StateBuilding
	job.ProgressPct = 40
	m.emit(&job, model.BuildEvent{Type: "phase", State: job.State, Phase: job.Phase, ProgressPct: 40, Stream: "sys", Line: "正在启动分离式远程构建进程..."})

	launchOut, err := tr.Exec(ctx, wrapper.LaunchScript(job, proj, cacheEnv, injectedEnv))
	if err != nil || launchOut.ExitCode != 0 {
		m.finalizeFailure(&job, proj, host, model.StateBuilding, 1, false, appendLog,
			fmt.Sprintf("启动远端包装脚本失败: %v %s", err, strings.TrimSpace(launchOut.Stderr)), allLines)
		return
	}
	for _, l := range strings.Split(launchOut.Stdout, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "PGID=") {
			job.RemotePgid, _ = strconv.Atoi(strings.TrimPrefix(strings.TrimSpace(l), "PGID="))
		}
	}
	_ = m.store.SaveJob(job)

	// 5. Tail remote logs & enforce total timeout + silence watchdog
	m.pollRemoteUntilDone(ctx, &job, proj, host, tr, &allLines, appendLog)
}

func (m *Manager) pollRemoteUntilDone(
	ctx context.Context,
	job *model.BuildJob,
	proj model.ProjectConfig,
	host model.HostConfig,
	tr transport.Transport,
	allLines *[]string,
	appendLog func(stream, line string),
) {
	totalTimeout := time.Duration(proj.TimeoutSec) * time.Second
	if totalTimeout <= 0 {
		totalTimeout = 30 * time.Minute
	}
	silenceTimeout := time.Duration(proj.SilenceTimeoutSec) * time.Second
	if silenceTimeout <= 0 {
		silenceTimeout = 10 * time.Minute
	}

	buildStart := time.Now()
	lastOutputAt := time.Now()
	diag := &parser.Diagnostics{}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}

		// Reload latest cancel flag.
		if latest, ok := m.store.GetJob(job.ID); ok && latest.CancelRequested {
			return
		}

		pCtx, pCancel := context.WithTimeout(ctx, 20*time.Second)
		out, err := tr.Exec(pCtx, wrapper.PollScript(job.RemoteJobDir, job.LogOffset))
		pCancel()
		if err != nil {
			continue
		}

		statusJSON, exitStr, nextOffset, logChunk, manifestTxt := parsePollOutput(out.Stdout)
		if statusJSON != "" && statusJSON != "{}" {
			var st struct {
				Phase string `json:"phase"`
				State string `json:"state"`
			}
			if json.Unmarshal([]byte(statusJSON), &st) == nil && st.Phase != "" && st.Phase != job.Phase {
				job.Phase = st.Phase
				if st.Phase == model.StateTesting {
					job.State = model.StateTesting
					job.ProgressPct = 75
				} else if st.Phase == model.StateCollectingArtifacts {
					job.State = model.StateCollectingArtifacts
					job.ProgressPct = 90
				}
				m.emit(job, model.BuildEvent{Type: "phase", State: job.State, Phase: job.Phase, ProgressPct: job.ProgressPct, Stream: "sys", Line: "进入阶段: " + job.Phase})
			}
		}

		if logChunk != "" {
			lastOutputAt = time.Now()
			for _, line := range strings.Split(logChunk, "\n") {
				if line == "" {
					continue
				}
				sanitized := anomaly.SanitizeANSI(line)
				if diag.ParseLine(sanitized) {
					job.StepCurrent = diag.StepCurrent
					job.StepTotal = diag.StepTotal
					job.StepLabel = diag.StepLabel
					job.WarningCount = diag.WarningCount
					job.ErrorCount = diag.ErrorCount
					if diag.StepTotal > 0 {
						pct := 40 + int(float64(diag.StepCurrent)/float64(diag.StepTotal)*45)
						if pct > job.ProgressPct && pct < 90 {
							job.ProgressPct = pct
						}
					}
				}
				appendLog("stdout", sanitized)
			}
		}
		if nextOffset > job.LogOffset {
			job.LogOffset = nextOffset
		}

		// Exit code observed!
		if strings.TrimSpace(exitStr) != "" {
			rc, _ := strconv.Atoi(strings.TrimSpace(exitStr))
			job.ExitCode = &rc
			job.BuildElapsedMs = time.Since(buildStart).Milliseconds()
			job.DurationByPhase[model.StateBuilding] = job.BuildElapsedMs
			if rc == 0 {
				m.finalizeSuccess(ctx, job, proj, host, tr, manifestTxt, appendLog)
			} else {
				m.finalizeFailure(job, proj, host, job.Phase, rc, false, appendLog, "", *allLines)
			}
			return
		}

		// Enforce total timeout & silence watchdog.
		if time.Since(buildStart) > totalTimeout {
			_, _ = tr.Exec(context.Background(), wrapper.CancelScriptWithJobID(job.RemoteJobDir, job.ID, 5))
			m.finalizeFailure(job, proj, host, job.Phase, 124, false, appendLog, "超出总构建超时时间", *allLines)
			return
		}
		if time.Since(lastOutputAt) > silenceTimeout {
			_, _ = tr.Exec(context.Background(), wrapper.CancelScriptWithJobID(job.RemoteJobDir, job.ID, 5))
			m.finalizeFailure(job, proj, host, job.Phase, 124, true, appendLog, "长时间无输出（疑似挂起）", *allLines)
			return
		}
	}
}

func (m *Manager) finalizeSuccess(
	ctx context.Context,
	job *model.BuildJob,
	proj model.ProjectConfig,
	host model.HostConfig,
	tr transport.Transport,
	manifestTxt string,
	appendLog func(stream, line string),
) {
	// Parse artifacts manifest.
	var artifacts []model.ArtifactEntry
	for _, line := range strings.Split(strings.TrimSpace(manifestTxt), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) >= 4 {
			sz, _ := strconv.ParseInt(parts[2], 10, 64)
			artifacts = append(artifacts, model.ArtifactEntry{
				Name:      parts[0],
				RelPath:   parts[1],
				RemoteDir: job.RemoteJobDir + "/out",
				Size:      sz,
				SHA256:    parts[3],
			})
		}
	}

	// Only pull artifacts locally when user explicitly opted into isolated_dir (default is remote_only).
	if job.ArtifactPolicy == model.ArtifactIsolatedDir && len(artifacts) > 0 {
		destRoot := strings.TrimSpace(proj.IsolatedArtifactsDir)
		if destRoot == "" {
			destRoot = filepath.Join(m.store.StateDir(), "artifacts")
		}
		targetDir := filepath.Join(destRoot, sanitizeID(proj.ID), job.ID)
		if err := os.MkdirAll(targetDir, 0o755); err == nil {
			for i := range artifacts {
				localPath := filepath.Join(targetDir, filepath.Base(artifacts[i].Name))
				f, oerr := os.Create(localPath)
				if oerr != nil {
					continue
				}
				h := sha256.New()
				mw := io.MultiWriter(f, h)
				derr := tr.DownloadFile(ctx, job.RemoteJobDir+"/out/"+artifacts[i].Name, mw)
				_ = f.Close()
				if derr == nil {
					got := hex.EncodeToString(h.Sum(nil))
					if artifacts[i].SHA256 == "" || strings.EqualFold(got, artifacts[i].SHA256) {
						artifacts[i].LocalPath = localPath
					}
				}
			}
		}
	}
	job.Artifacts = artifacts

	// Automatic retention cleanup (best effort).
	job.Phase = model.StateCleaning
	job.ProgressPct = 95
	_ = m.RunGC(ctx, host, false)

	now := time.Now().UTC()
	job.State = model.StateSucceeded
	job.Phase = model.StateSucceeded
	job.ProgressPct = 100
	job.FinishedAt = &now
	if job.StartedAt != nil {
		job.TotalElapsedMs = now.Sub(*job.StartedAt).Milliseconds()
	}
	rc := 0
	job.ExitCode = &rc

	recoveredFrom, regression, baseline := m.store.RecordBuildOutcome(proj.ID, job.State, job.TotalElapsedMs, job.WarningCount)
	job.RecoveredFromFailures = recoveredFrom

	appendLog("sys", fmt.Sprintf("构建成功！耗时 %.1fs，产物 %d 个（策略: %s）", float64(job.TotalElapsedMs)/1000.0, len(artifacts), job.ArtifactPolicy))
	m.emit(job, model.BuildEvent{Type: "done", State: job.State, Phase: job.Phase, ProgressPct: 100, Stream: "sys", Line: "构建成功"})

	// Recovery notification after consecutive failures.
	if recoveredFrom > 0 && proj.NotifyOnRecovery && m.notifier.Configured() {
		body := fmt.Sprintf("项目：%s\n主机：%s\n耗时：%.1fs\nCommit：%s\n说明：在连续失败 %d 次后已恢复成功。",
			proj.Name, host.Name, float64(job.TotalElapsedMs)/1000.0, job.GitCommit, recoveredFrom)
		_, _ = m.notifier.Send(context.Background(),
			fmt.Sprintf("[恢复] 远程构建已恢复：%s", proj.Name),
			m.scrubber.Scrub(body), "info",
			fmt.Sprintf("rb:recover:%s:%s", proj.ID, host.ID),
			[]string{"remote-build", "recovery", proj.ID}, true)
	}
	// Regression alert (optional).
	if regression && proj.NotifyOnRegression && m.notifier.Configured() {
		body := fmt.Sprintf("项目：%s\n主机：%s\n本次耗时：%.1fs（基线中位数：%.1fs）",
			proj.Name, host.Name, float64(job.TotalElapsedMs)/1000.0, float64(baseline.MedianDurationMs)/1000.0)
		_, _ = m.notifier.Send(context.Background(),
			fmt.Sprintf("[性能回退] 远程构建耗时骤增：%s", proj.Name),
			m.scrubber.Scrub(body), "warning",
			fmt.Sprintf("rb:regress:%s:%s", proj.ID, host.ID),
			[]string{"remote-build", "regression", proj.ID}, false)
	}
	m.saveJobAudit(job, appendLog)
}

func (m *Manager) finalizeFailure(
	job *model.BuildJob,
	proj model.ProjectConfig,
	host model.HostConfig,
	failedPhase string,
	exitCode int,
	hung bool,
	appendLog func(stream, line string),
	extraMsg string,
	allLines []string,
) {
	if extraMsg != "" {
		appendLog("stderr", extraMsg)
		allLines = append(allLines, extraMsg)
	}
	now := time.Now().UTC()
	state := model.StateFailed
	if exitCode == 124 {
		state = model.StateTimedOut
	}
	if job.CancelRequested {
		state = model.StateCancelled
	}

	cls := anomaly.Classify(proj.ID, host.ID, state, failedPhase, exitCode, job.CancelRequested, hung, allLines)
	job.State = state
	job.Phase = failedPhase
	job.ExitCode = &exitCode
	job.ErrorClass = cls.Class
	job.ErrorSummary = m.scrubber.Scrub(cls.Summary)
	job.NextActionHint = anomaly.NextActionHint(cls.Class)
	job.DedupeKey = cls.DedupeKey
	job.RootCauseLines = scrubSlice(m.scrubber, cls.RootCauseLines)
	job.TailLines = scrubSlice(m.scrubber, cls.TailLines)
	job.FinishedAt = &now
	if job.StartedAt != nil {
		job.TotalElapsedMs = now.Sub(*job.StartedAt).Milliseconds()
	}

	_, _, _ = m.store.RecordBuildOutcome(proj.ID, job.State, job.TotalElapsedMs, job.WarningCount)

	if cls.ShouldNotify && proj.NotifyOnFailure && m.notifier.Configured() {
		var sb strings.Builder
		fmt.Fprintf(&sb, "项目：%s\n主机：%s (%s)\n阶段：%s\n异常分类：%s\n退出码：%d\n耗时：%.1fs\nCommit：%s (dirty=%v)\n任务ID：%s\n",
			proj.Name, host.Name, host.Backend, failedPhase, cls.Class, exitCode,
			float64(job.TotalElapsedMs)/1000.0, job.GitCommit, job.GitDirty, job.ID)
		if len(job.RootCauseLines) > 0 {
			sb.WriteString("\n【根因摘录】\n")
			sb.WriteString(strings.Join(job.RootCauseLines, "\n"))
		}
		if len(job.TailLines) > 0 {
			sb.WriteString("\n\n【末尾日志】\n")
			sb.WriteString(strings.Join(job.TailLines, "\n"))
		}
		sent, _ := m.notifier.Send(context.Background(),
			fmt.Sprintf("[%s] 远程构建失败：%s", strings.ToUpper(cls.Class), proj.Name),
			m.scrubber.Scrub(sb.String()),
			cls.Severity,
			cls.DedupeKey,
			[]string{"remote-build", cls.Class, proj.ID},
			false,
		)
		job.AnomalyNotified = sent
	}

	m.emit(job, model.BuildEvent{
		Type:       "done",
		State:      job.State,
		Phase:      job.Phase,
		Stream:     "stderr",
		Line:       fmt.Sprintf("构建结束: %s (%s, exit=%d)", job.State, job.ErrorClass, exitCode),
		ErrorClass: job.ErrorClass,
	})
	m.saveJobAudit(job, appendLog)
}

func (m *Manager) saveJobAudit(job *model.BuildJob, appendLog func(stream, line string)) {
	if job == nil || m.store == nil {
		return
	}
	rec := BuildJobAuditRecord(job, nil, nil)
	if rec == nil {
		return
	}
	if err := m.store.SaveBuildAudit(rec); err != nil {
		if appendLog != nil {
			appendLog("sys", fmt.Sprintf("⚠ 审计记录写入失败（已降级，不影响构建结果）: %v", err))
		}
		return
	}
	_, _ = m.store.CleanupBuildAudits(200, 30)
}

// BuildDigest returns a compact, token-efficient summary for AI Agents.
func (m *Manager) BuildDigest(job model.BuildJob, timedOutWait bool) model.BuildDigest {
	return model.BuildDigest{
		JobID:          job.ID,
		ProjectID:      job.ProjectID,
		ProjectName:    job.ProjectName,
		HostName:       job.HostName,
		State:          job.State,
		Phase:          job.Phase,
		ProgressPct:    job.ProgressPct,
		ExitCode:       job.ExitCode,
		ErrorClass:     job.ErrorClass,
		ErrorSummary:   job.ErrorSummary,
		NextActionHint: job.NextActionHint,
		RootCauseLines: job.RootCauseLines,
		TailLines:      job.TailLines,
		Artifacts:      job.Artifacts,
		SourceDigest:   job.SourceDigest,
		Pinned:         job.Pinned,
		WarningCount:   job.WarningCount,
		ErrorCount:     job.ErrorCount,
		TotalElapsedMs: job.TotalElapsedMs,
		TriggeredBy:    job.TriggeredBy,
		LastSeq:        job.LastSeq,
		TimedOutWait:   timedOutWait,
	}
}

// WaitForJob blocks up to timeout until job reaches a terminal state (prevents tight Agent polling loops).
func (m *Manager) WaitForJob(ctx context.Context, jobID string, timeout time.Duration) (model.BuildDigest, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.BuildDigest{}, fmt.Errorf("构建任务不存在: %s", jobID)
	}
	if model.IsTerminalState(job.State) {
		return m.BuildDigest(job, false), nil
	}
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	if timeout > 300*time.Second {
		timeout = 300 * time.Second
	}
	ch, unsub := m.Subscribe(jobID)
	defer unsub()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			latest, _ := m.store.GetJob(jobID)
			return m.BuildDigest(latest, true), ctx.Err()
		case <-timer.C:
			latest, _ := m.store.GetJob(jobID)
			return m.BuildDigest(latest, true), nil
		case ev, open := <-ch:
			if !open || ev.Type == "done" {
				latest, _ := m.store.GetJob(jobID)
				return m.BuildDigest(latest, false), nil
			}
		}
	}
}

// SetJobPinned marks or unmarks a job's artifacts as protected from GC.
func (m *Manager) SetJobPinned(jobID string, pinned bool, note string) (model.BuildJob, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.BuildJob{}, fmt.Errorf("构建任务不存在: %s", jobID)
	}
	job.Pinned = pinned
	job.PinNote = strings.TrimSpace(note)
	if err := m.store.SaveJob(job); err != nil {
		return model.BuildJob{}, err
	}
	m.emit(&job, model.BuildEvent{
		Type:   "state",
		State:  job.State,
		Phase:  job.Phase,
		Stream: "sys",
		Line:   fmt.Sprintf("产物保护已%s%s", map[bool]string{true: "开启 (Pinned)", false: "解除"}[pinned], func() string { if job.PinNote != "" { return "：" + job.PinNote }; return "" }()),
	})
	return job, nil
}

// ExecOnArtifact executes a follow-up one-shot command (deploy/smoke/inspect) bound to a succeeded job's artifacts.
func (m *Manager) ExecOnArtifact(ctx context.Context, jobID string, req model.ArtifactExecRequest) (model.ArtifactExecRecord, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.ArtifactExecRecord{}, fmt.Errorf("构建任务不存在: %s", jobID)
	}
	if job.State != model.StateSucceeded {
		return model.ArtifactExecRecord{}, fmt.Errorf("仅允许在已成功 (Succeeded) 的构建任务上执行依赖产物的透传命令（当前状态: %s）", job.State)
	}
	cmd := strings.TrimSpace(req.Command)
	if cmd == "" {
		return model.ArtifactExecRecord{}, fmt.Errorf("command 不能为空")
	}
	if isHigh, _ := wrapper.IsHighRiskDeployCommand(cmd); isHigh {
		if err := m.consumeConfirmToken(ctx, jobID, cmd, req.ConfirmToken); err != nil {
			return model.ArtifactExecRecord{}, err
		}
	}
	if idem := strings.TrimSpace(req.IdempotencyKey); idem != "" {
		for _, prev := range job.ExecHistory {
			if prev.IdempotencyKey == idem {
				return prev, nil
			}
		}
	}
	host, ok := m.store.GetHost(job.HostID)
	if !ok {
		return model.ArtifactExecRecord{}, fmt.Errorf("关联的远端主机不存在")
	}
	proj, _ := m.store.GetProject(job.ProjectID)
	tr, err := transport.Resolve(host, m.store, m.notifier)
	if err != nil {
		return model.ArtifactExecRecord{}, err
	}

	injected := make(map[string]string)
	for _, sk := range proj.SecretEnvKeys {
		if val := os.Getenv(sk); val != "" {
			injected[sk] = val
			m.scrubber.Register(val)
		}
	}

	timeoutSec := req.TimeoutSeconds
	if timeoutSec <= 0 {
		timeoutSec = 180
	}
	if timeoutSec > 600 {
		timeoutSec = 600
	}
	triggeredBy := req.TriggeredBy
	if triggeredBy == "" {
		triggeredBy = "manual"
	}

	started := time.Now().UTC()
	eCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()
	out, execErr := tr.Exec(eCtx, wrapper.ArtifactExecScript(job, cmd, injected))
	finished := time.Now().UTC()

	rc := out.ExitCode
	stderr := out.Stderr
	if execErr != nil && rc == 0 {
		rc = 1
		stderr = strings.TrimSpace(stderr + "\n" + execErr.Error())
	}
	rec := model.ArtifactExecRecord{
		ID:             newJobID(),
		Command:        m.scrubber.Scrub(cmd),
		ExitCode:       rc,
		DurationMs:     finished.Sub(started).Milliseconds(),
		TriggeredBy:    triggeredBy,
		IdempotencyKey: strings.TrimSpace(req.IdempotencyKey),
		StdoutTail:     tailText(m.scrubber.Scrub(anomaly.SanitizeANSI(out.Stdout)), 2500),
		StderrTail:     tailText(m.scrubber.Scrub(anomaly.SanitizeANSI(stderr)), 1500),
		StartedAt:      started,
		FinishedAt:     finished,
	}
	job.ExecHistory = append(job.ExecHistory, rec)
	if len(job.ExecHistory) > 30 {
		job.ExecHistory = job.ExecHistory[len(job.ExecHistory)-30:]
	}
	m.emit(&job, model.BuildEvent{
		Type:   "log",
		State:  job.State,
		Phase:  "ArtifactExec",
		Stream: map[bool]string{true: "stdout", false: "stderr"}[rc == 0],
		Line:   fmt.Sprintf("[%s] 产物透传命令 (exit=%d, %dms): %s", triggeredBy, rc, rec.DurationMs, rec.Command),
	})
	return rec, nil
}

func tailText(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return "...(truncated)\n" + s[len(s)-max:]
}

func (m *Manager) reconcileInFlightJobs() {
	jobs := m.store.ListJobs("", 50)
	for _, j := range jobs {
		if model.IsTerminalState(j.State) || j.RemoteJobDir == "" {
			continue
		}
		proj, pok := m.store.GetProject(j.ProjectID)
		host, hok := m.store.GetHost(j.HostID)
		if !pok || !hok {
			continue
		}
		tr, err := transport.Resolve(host, m.store, m.notifier)
		if err != nil {
			continue
		}
		ctx, cancel := context.WithCancel(m.bgCtx)
		m.mu.Lock()
		m.cancels[j.ID] = cancel
		m.mu.Unlock()
		jobCopy := j
		go func() {
			defer func() {
				m.mu.Lock()
				delete(m.cancels, jobCopy.ID)
				m.mu.Unlock()
			}()
			// Hydrate previously persisted log lines so post-restart failure classification preserves root cause.
			priorEvents := m.store.ReadEventsAfter(jobCopy.ID, 0, 5000)
			var lines []string
			for _, ev := range priorEvents {
				if ev.Line != "" && (ev.Stream == "stdout" || ev.Stream == "stderr") {
					lines = append(lines, ev.Line)
				}
			}
			appendLog := func(stream, line string) {
				lines = append(lines, line)
				m.emit(&jobCopy, model.BuildEvent{Type: "log", State: jobCopy.State, Phase: jobCopy.Phase, Stream: stream, Line: line})
			}
			appendLog("sys", "插件重启后已重新附着到分离执行中的远程构建任务...")
			m.pollRemoteUntilDone(ctx, &jobCopy, proj, host, tr, &lines, appendLog)
		}()
	}
}

// WatchStatuses returns current P2 file-watch status across projects.
func (m *Manager) WatchStatuses() []model.WatchProjectStatus {
	projects := m.store.ListProjects()
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]model.WatchProjectStatus, 0, len(projects))
	for _, p := range projects {
		ws := m.watchState[p.ID]
		st := model.WatchProjectStatus{
			ProjectID:   p.ID,
			ProjectName: p.Name,
			Enabled:     p.WatchEnabled,
			DebounceMs:  p.WatchDebounceMs,
		}
		if ws != nil {
			st.LastHash = ws.lastHash
			st.LastTrigger = ws.lastTrigger
			st.TriggerCount = ws.triggerCount
		}
		out = append(out, st)
	}
	return out
}

func (m *Manager) watchLoop() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-m.bgCtx.Done():
			return
		case <-ticker.C:
		}
		for _, p := range m.store.ListProjects() {
			if !p.WatchEnabled {
				continue
			}
			host, ok := m.store.GetHost(p.HostID)
			if !ok {
				continue
			}
			ctx, cancel := context.WithTimeout(m.bgCtx, 5*time.Second)
			prep, err := packer.BuildPlan(ctx, p, host)
			cancel()
			if err != nil {
				continue
			}
			hash := prep.Plan.SourceTreeHash
			debounce := time.Duration(p.WatchDebounceMs) * time.Millisecond
			if debounce <= 0 {
				debounce = 3 * time.Second
			}

			shouldTrigger := false
			m.mu.Lock()
			ws := m.watchState[p.ID]
			if ws == nil {
				ws = &watchEntry{lastHash: hash}
				m.watchState[p.ID] = ws
			} else if hash != ws.lastHash {
				if ws.pendingHash != hash {
					ws.pendingHash = hash
					ws.pendingSince = time.Now()
				} else if time.Since(ws.pendingSince) >= debounce {
					ws.lastHash = hash
					ws.pendingHash = ""
					now := time.Now().UTC()
					ws.lastTrigger = &now
					ws.triggerCount++
					shouldTrigger = true
				}
			}
			m.mu.Unlock()

			if shouldTrigger {
				_, _ = m.StartBuild(p.ID, "file-watch", false)
			}
		}
	}
}

func (m *Manager) getProjectLock(key string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	if l, ok := m.projLocks[key]; ok {
		return l
	}
	l := &sync.Mutex{}
	m.projLocks[key] = l
	return l
}

func (m *Manager) getHostSem(hostID string, maxConc int) chan struct{} {
	if maxConc <= 0 {
		maxConc = 2
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if ch, ok := m.hostSems[hostID]; ok {
		return ch
	}
	ch := make(chan struct{}, maxConc)
	m.hostSems[hostID] = ch
	return ch
}

func parsePollOutput(raw string) (statusJSON, exitStr string, offset int64, logChunk, manifest string) {
	sections := map[string]string{}
	current := ""
	var buf strings.Builder
	flush := func() {
		if current != "" {
			sections[current] = buf.String()
		}
		buf.Reset()
	}
	for _, line := range strings.Split(raw, "\n") {
		if strings.HasPrefix(line, "---STATUS---") {
			flush()
			current = "status"
			continue
		}
		if strings.HasPrefix(line, "---EXIT---") {
			flush()
			current = "exit"
			continue
		}
		if strings.HasPrefix(line, "---OFFSET=") && strings.HasSuffix(line, "---") {
			flush()
			num := strings.TrimSuffix(strings.TrimPrefix(line, "---OFFSET="), "---")
			offset, _ = strconv.ParseInt(strings.TrimSpace(num), 10, 64)
			current = "log"
			continue
		}
		if strings.HasPrefix(line, "---MANIFEST---") {
			flush()
			current = "manifest"
			continue
		}
		if buf.Len() > 0 {
			buf.WriteByte('\n')
		}
		buf.WriteString(line)
	}
	flush()
	return strings.TrimSpace(sections["status"]), strings.TrimSpace(sections["exit"]), offset, sections["log"], sections["manifest"]
}

func formatToolchain(p model.HostProbeResult) string {
	var parts []string
	for _, k := range []string{"go", "dotnet", "node", "cargo", "python3", "docker", "gcc"} {
		if v, ok := p.Tools[k]; ok && v != "" {
			parts = append(parts, k+": "+v)
		}
	}
	if len(parts) > 4 {
		parts = parts[:4]
	}
	return strings.Join(parts, " | ")
}

func scrubSlice(sc *anomaly.Scrubber, in []string) []string {
	out := make([]string, len(in))
	for i, s := range in {
		out[i] = sc.Scrub(s)
	}
	return out
}

func newJobID() string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return fmt.Sprintf("rb-%s-%s", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(b))
}

func sanitizeID(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "default"
	}
	return b.String()
}
