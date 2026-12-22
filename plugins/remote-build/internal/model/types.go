package model

import "time"

// BackendType identifies how remote-build connects to and executes on a build host.
const (
	BackendSSHCLI      = "ssh_cli"
	BackendSSHNative   = "ssh_native"
	BackendHostBroker  = "host_broker"
	BackendManagedNode = "managed_node"
)

// AuthType identifies SSH authentication method.
const (
	AuthKey      = "key"
	AuthPassword = "password"
	AuthAgent    = "agent"
	AuthBroker   = "broker"
)

// ArtifactPolicy controls where build outputs live (default: remote_only).
const (
	ArtifactRemoteOnly  = "remote_only"
	ArtifactIsolatedDir = "isolated_dir"
	ArtifactVerifyOnly  = "verify_only"
)

// SourceMode selects how source code is synchronized one-way to the remote host.
// Git modes remain the default and recommended path for formal repositories;
// direct_tar is an explicit opt-in non-Git one-way tar.gz mode.
const (
	SourceModeGitRemote = "git_remote" // Remote clones/fetches directly from gitRepoUrl
	SourceModeGitPatch  = "git_patch"  // Remote checks out baseCommit + applies binary diff + untracked files
	SourceModeGitBundle = "git_bundle" // Local Git repo streams git bundle + optional WIP diff (no external Git server required)
	SourceModeDirectTar = "direct_tar" // Opt-in non-Git one-way filtered tar.gz upload with atomic src swap
)

// IgnoreMode is kept for untracked-file filtering inside Git workspaces.
const (
	IgnoreGitAndRules = "git_and_ignore"
)

// CachePreset identifies persistent dependency cache layouts on the remote host.
const (
	CacheNone           = "none"
	CacheDotNet         = "dotnet"
	CacheGo             = "go"
	CacheNode           = "node"
	CachePython         = "python"
	CacheRust           = "rust"
	CacheDockerBuildKit = "docker_buildkit"
)

// Build states (deterministic FSM).
const (
	StateQueued              = "Queued"
	StatePreflight           = "Preflight"
	StateSyncing             = "Syncing"
	StatePreparingEnv        = "PreparingEnv"
	StateBuilding            = "Building"
	StateTesting             = "Testing"
	StateCollectingArtifacts = "CollectingArtifacts"
	StateCleaning            = "Cleaning"
	StateSucceeded           = "Succeeded"
	StateFailed              = "Failed"
	StateCancelled           = "Cancelled"
	StateTimedOut            = "TimedOut"
)

// Anomaly classes.
const (
	AnomalyNone              = ""
	AnomalyCancelledByUser   = "cancelled_by_user"
	AnomalyPreflightError    = "preflight_error"
	AnomalySyncError         = "sync_error"
	AnomalyDiskFull          = "disk_full"
	AnomalyOOMKilled         = "oom_killed"
	AnomalyCompileError      = "compile_error"
	AnomalyTestFailure       = "test_failure"
	AnomalyTimeout           = "timeout"
	AnomalyHungNoOutput      = "hung_no_output"
	AnomalyRegressionWarning = "regression_warning"
	AnomalyBuildRecovered    = "build_recovered"
)

// IsTerminalState reports whether a build state will not transition further.
func IsTerminalState(state string) bool {
	switch state {
	case StateSucceeded, StateFailed, StateCancelled, StateTimedOut:
		return true
	default:
		return false
	}
}

// HostConfig defines a remote build host target.
type HostConfig struct {
	ID                  string    `json:"id"`
	Name                string    `json:"name"`
	Backend             string    `json:"backend"`                       // ssh_cli | ssh_native | host_broker | managed_node
	Host                string    `json:"host,omitempty"`
	Port                int       `json:"port,omitempty"`
	User                string    `json:"user,omitempty"`
	AuthType            string    `json:"authType,omitempty"`            // key | password | agent | broker
	KeyPath             string    `json:"keyPath,omitempty"`
	CredentialEnvKey    string    `json:"credentialEnvKey,omitempty"`    // env var name from SharedEnvProfiles v2
	EncryptedSecret     string    `json:"-"`                             // encrypted password/passphrase/key in storage
	HasStoredSecret     bool      `json:"hasStoredSecret,omitempty"`     // safe display flag
	HostKeyFingerprint  string    `json:"hostKeyFingerprint,omitempty"`  // SHA256:... pinned host key
	RemoteHostID        string    `json:"remoteHostId,omitempty"`        // LWT host_broker reference
	ManagedNodeID       string    `json:"managedNodeId,omitempty"`       // LWT managed_node reference
	RemoteBaseDir       string    `json:"remoteBaseDir"`                 // e.g. /var/lib/lwt-build
	MinFreeDiskMB       int64     `json:"minFreeDiskMB"`                 // preflight minimum free space
	MaxConcurrentBuilds int       `json:"maxConcurrentBuilds"`
	KeepLastN           int       `json:"keepLastN"`
	MaxAgeDays          int       `json:"maxAgeDays"`
	DockerGcEnabled     bool      `json:"dockerGcEnabled,omitempty"`
	DockerKeepStorageMB int64     `json:"dockerKeepStorageMB,omitempty"`
	DockerPruneDangling bool      `json:"dockerPruneDangling,omitempty"`
	SshOptions          []string  `json:"sshOptions,omitempty"`
	Tags                []string  `json:"tags,omitempty"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
}

// HostUpsertRequest is accepted by create/update endpoints (carries optional write-only secret).
type HostUpsertRequest struct {
	HostConfig
	Secret string `json:"secret,omitempty"` // password, key passphrase, or PEM key content (write-only)
}

// ProjectConfig defines a reusable remote build project preset.
type ProjectConfig struct {
	ID                   string            `json:"id"`
	Name                 string            `json:"name"`
	SourceMode           string            `json:"sourceMode"`              // git_remote | git_patch | git_bundle (Git mandatory)
	GitRepoURL           string            `json:"gitRepoUrl,omitempty"`    // required for git_remote / git_patch
	GitRef               string            `json:"gitRef,omitempty"`        // branch, tag, or commit SHA (default: HEAD / main)
	GitAuthEnvKey        string            `json:"gitAuthEnvKey,omitempty"` // env var name from SharedEnvProfiles v2 (used via ephemeral GIT_ASKPASS)
	GitShallow           bool              `json:"gitShallow,omitempty"`    // optional --depth 1 for git_remote
	LocalSourceDir       string            `json:"localSourceDir,omitempty"`
	HostID               string            `json:"hostId"`
	IgnoreMode           string            `json:"ignoreMode"` // git_and_ignore (Git mandatory)
	ExtraExcludes        []string          `json:"extraExcludes,omitempty"`
	IncludeGitDir        bool              `json:"includeGitDir,omitempty"`
	AllowEnvFiles        bool              `json:"allowEnvFiles,omitempty"`
	RespectDockerIgnore  bool              `json:"respectDockerIgnore,omitempty"`
	PreBuildCommand      string            `json:"preBuildCommand,omitempty"`
	BuildCommand         string            `json:"buildCommand"`
	TestCommand          string            `json:"testCommand,omitempty"`
	WorkSubdir           string            `json:"workSubdir,omitempty"`
	EnvVars              map[string]string `json:"envVars,omitempty"`
	SecretEnvKeys        []string          `json:"secretEnvKeys,omitempty"` // env var names pulled from plugin process env (SharedEnvProfiles v2)
	CachePreset          string            `json:"cachePreset"`             // none | dotnet | go | node | python | rust | docker_buildkit
	CustomCacheEnv       map[string]string `json:"customCacheEnv,omitempty"`
	ArtifactPolicy       string            `json:"artifactPolicy"` // remote_only (default) | isolated_dir | verify_only
	ArtifactPaths        []string          `json:"artifactPaths,omitempty"`
	IsolatedArtifactsDir string            `json:"isolatedArtifactsDir,omitempty"`
	TimeoutSec           int               `json:"timeoutSec"`
	SilenceTimeoutSec    int               `json:"silenceTimeoutSec"`
	NotifyOnFailure      bool              `json:"notifyOnFailure"`
	NotifyOnRecovery     bool              `json:"notifyOnRecovery"`
	NotifyOnRegression   bool              `json:"notifyOnRegression,omitempty"`
	RegressionFactor     float64           `json:"regressionFactor,omitempty"`
	WatchEnabled         bool              `json:"watchEnabled,omitempty"`
	WatchDebounceMs      int               `json:"watchDebounceMs,omitempty"`
	CreatedAt            time.Time         `json:"createdAt"`
	UpdatedAt            time.Time         `json:"updatedAt"`
}

// ArtifactEntry describes a single verified output artifact.
type ArtifactEntry struct {
	Name      string `json:"name"`
	RelPath   string `json:"relPath"`
	RemoteDir string `json:"remoteDir"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
	LocalPath string `json:"localPath,omitempty"`
}

// FileStatEntry is a summary item for Dry-Run preview.
type FileStatEntry struct {
	RelPath string `json:"relPath"`
	Size    int64  `json:"size"`
}

// BuildPlan represents a Dry-Run preview of source synchronization.
type BuildPlan struct {
	ProjectID          string          `json:"projectId,omitempty"`
	ProjectName        string          `json:"projectName,omitempty"`
	HostID             string          `json:"hostId,omitempty"`
	LocalSourceDir     string          `json:"localSourceDir"`
	RemoteWorkspaceDir string          `json:"remoteWorkspaceDir"`
	IgnoreStrategy     string          `json:"ignoreStrategy"`
	FileCount          int             `json:"fileCount"`
	TotalBytes         int64           `json:"totalBytes"`
	ExcludedCount      int             `json:"excludedCount"`
	BlockedSecrets     []string        `json:"blockedSecrets,omitempty"`
	LargestFiles       []FileStatEntry `json:"largestFiles,omitempty"`
	CRLFWarnings       int             `json:"crlfWarnings,omitempty"`
	GitCommit          string          `json:"gitCommit,omitempty"`
	GitBranch          string          `json:"gitBranch,omitempty"`
	GitDirty           bool            `json:"gitDirty,omitempty"`
	SourceTreeHash     string          `json:"sourceTreeHash"`
	ArtifactPolicy     string          `json:"artifactPolicy"`
	CachePreset        string          `json:"cachePreset"`
	Warnings           []string        `json:"warnings,omitempty"`
	CanProceed         bool            `json:"canProceed"`
	BlockReason        string          `json:"blockReason,omitempty"`
	GeneratedAt        time.Time       `json:"generatedAt"`
}

// BuildJob is the persisted immutable-ish record of a build execution.
type BuildJob struct {
	ID                    string           `json:"id"`
	ProjectID             string           `json:"projectId"`
	ProjectName           string           `json:"projectName"`
	HostID                string           `json:"hostId"`
	HostName              string           `json:"hostName"`
	Backend               string           `json:"backend"`
	State                 string           `json:"state"`
	Phase                 string           `json:"phase"`
	ProgressPct           int              `json:"progressPct"`
	StepCurrent           int              `json:"stepCurrent,omitempty"`
	StepTotal             int              `json:"stepTotal,omitempty"`
	StepLabel             string           `json:"stepLabel,omitempty"`
	ExitCode              *int             `json:"exitCode,omitempty"`
	ErrorClass            string               `json:"errorClass,omitempty"`
	ErrorSummary          string               `json:"errorSummary,omitempty"`
	NextActionHint        string               `json:"nextActionHint,omitempty"`
	RootCauseLines        []string             `json:"rootCauseLines,omitempty"`
	TailLines             []string             `json:"tailLines,omitempty"`
	DedupeKey             string               `json:"dedupeKey,omitempty"`
	Pinned                bool                 `json:"pinned"`
	PinNote               string               `json:"pinNote,omitempty"`
	IdempotencyKey        string               `json:"idempotencyKey,omitempty"`
	ExecHistory           []ArtifactExecRecord `json:"execHistory,omitempty"`
	GitCommit             string           `json:"gitCommit,omitempty"`
	GitBranch             string           `json:"gitBranch,omitempty"`
	GitDirty              bool             `json:"gitDirty,omitempty"`
	SourceDigest          string           `json:"sourceDigest,omitempty"`
	SourceTreeHash        string           `json:"sourceTreeHash,omitempty"`
	SourceFiles           int              `json:"sourceFiles"`
	SourceBytes           int64            `json:"sourceBytes"`
	DirtyDuringSync       bool             `json:"dirtyDuringSync,omitempty"`
	SyncElapsedMs         int64            `json:"syncElapsedMs"`
	BuildElapsedMs        int64            `json:"buildElapsedMs"`
	TestElapsedMs         int              `json:"testElapsedMs"`
	TotalElapsedMs        int64            `json:"totalElapsedMs"`
	DurationByPhase       map[string]int64 `json:"durationByPhase,omitempty"`
	WarningCount          int              `json:"warningCount"`
	ErrorCount            int              `json:"errorCount"`
	ToolchainInfo         string           `json:"toolchainInfo,omitempty"`
	ArtifactPolicy        string           `json:"artifactPolicy"`
	Artifacts             []ArtifactEntry  `json:"artifacts,omitempty"`
	RemoteWorkspaceDir    string           `json:"remoteWorkspaceDir"`
	RemoteJobDir          string           `json:"remoteJobDir"`
	RemotePgid            int              `json:"remotePgid,omitempty"`
	LogOffset             int64            `json:"logOffset,omitempty"`
	LastSeq               int64            `json:"lastSeq"`
	CancelRequested       bool             `json:"cancelRequested,omitempty"`
	AnomalyNotified       bool             `json:"anomalyNotified,omitempty"`
	RecoveredFromFailures int              `json:"recoveredFromFailures,omitempty"`
	TriggeredBy           string           `json:"triggeredBy,omitempty"`
	BuildCommand          string           `json:"buildCommand,omitempty"`
	TestCommand           string           `json:"testCommand,omitempty"`
	AIDiagnosis           string           `json:"aiDiagnosis,omitempty"`
	AIDiagnosisStatus     string           `json:"aiDiagnosisStatus,omitempty"`
	CreatedAt             time.Time        `json:"createdAt"`
	StartedAt             *time.Time       `json:"startedAt,omitempty"`
	FinishedAt            *time.Time       `json:"finishedAt,omitempty"`
}

// BuildEvent is emitted over SSE and persisted in logs/<jobId>.ndjson.
type BuildEvent struct {
	Seq          int64     `json:"seq"`
	Time         time.Time `json:"time"`
	Type         string    `json:"type"` // state | phase | log | progress | anomaly | artifact | done
	State        string    `json:"state,omitempty"`
	Phase        string    `json:"phase,omitempty"`
	Stream       string    `json:"stream,omitempty"` // stdout | stderr | sys
	Line         string    `json:"line,omitempty"`
	ProgressPct  int       `json:"progressPct,omitempty"`
	StepCurrent  int       `json:"stepCurrent,omitempty"`
	StepTotal    int       `json:"stepTotal,omitempty"`
	WarningCount int       `json:"warningCount,omitempty"`
	ErrorCount   int       `json:"errorCount,omitempty"`
	ErrorClass   string    `json:"errorClass,omitempty"`
}

// ArtifactExecRecord audits a follow-up deploy/smoke/inspect command executed against a succeeded job.
type ArtifactExecRecord struct {
	ID             string    `json:"id"`
	Command        string    `json:"command"`
	ExitCode       int       `json:"exitCode"`
	DurationMs     int64     `json:"durationMs"`
	TriggeredBy    string    `json:"triggeredBy"`
	IdempotencyKey string    `json:"idempotencyKey,omitempty"`
	StdoutTail     string    `json:"stdoutTail,omitempty"`
	StderrTail     string    `json:"stderrTail,omitempty"`
	StartedAt      time.Time `json:"startedAt"`
	FinishedAt     time.Time `json:"finishedAt"`
}

// ArtifactExecRequest invokes a one-shot command bound to a succeeded build job's artifacts.
type ArtifactExecRequest struct {
	Command        string `json:"command"`
	TimeoutSeconds int    `json:"timeoutSeconds,omitempty"`
	TriggeredBy    string `json:"triggeredBy,omitempty"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
	ConfirmToken   string `json:"confirmToken,omitempty"` // required when command is classified high-risk
}

// ArtifactExecPrepareResponse returns a single-use 60s confirmation token (via host HighRiskConfirmService or local fallback).
type ArtifactExecPrepareResponse struct {
	IsHighRisk   bool      `json:"isHighRisk"`
	RiskReason   string    `json:"riskReason,omitempty"`
	Preview      string    `json:"preview"`
	ConfirmToken string    `json:"confirmToken"`
	ExpiresAt    time.Time `json:"expiresAt"`
	Source       string    `json:"source"` // host_confirm_service | local_fallback
}

// DebugSession models a long-lived remote debug session bound STRICTLY to remote 127.0.0.1:<port>.
type DebugSession struct {
	ID             string     `json:"id"`
	JobID          string     `json:"jobId"`
	ProjectID      string     `json:"projectId"`
	ProjectName    string     `json:"projectName"`
	HostID         string     `json:"hostId"`
	HostName       string     `json:"hostName"`
	Preset         string     `json:"preset"` // dlv | vsdbg | node | python | custom
	Command        string     `json:"command"`
	RemotePort     int        `json:"remotePort"` // strictly bound to 127.0.0.1:<remotePort>
	RemotePgid     int        `json:"remotePgid,omitempty"`
	RemoteDir      string     `json:"remoteDir"`
	State          string     `json:"state"` // Running | Stopped | Error
	IdleTtlSec     int        `json:"idleTtlSec"`
	WsPath         string     `json:"wsPath"`
	ForwardHint    string     `json:"forwardHint"`
	TriggeredBy    string     `json:"triggeredBy,omitempty"`
	Error          string     `json:"error,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
	LastActivityAt time.Time  `json:"lastActivityAt"`
	StoppedAt      *time.Time `json:"stoppedAt,omitempty"`
}

// StartDebugRequest launches a remote debugger bound to 127.0.0.1:<remotePort>.
type StartDebugRequest struct {
	Preset      string `json:"preset"`               // dlv | vsdbg | node | python | custom
	Command     string `json:"command,omitempty"`    // optional override for custom
	RemotePort  int    `json:"remotePort,omitempty"` // 1024..65535 (defaults per preset)
	IdleTtlSec  int    `json:"idleTtlSec,omitempty"` // default 1800s (30m)
	TriggeredBy string `json:"triggeredBy,omitempty"`
}

// BuildDigest is a compact, token-efficient summary designed primarily for AI Agents.
type BuildDigest struct {
	JobID          string          `json:"jobId"`
	ProjectID      string          `json:"projectId"`
	ProjectName    string          `json:"projectName"`
	HostName       string          `json:"hostName"`
	State          string          `json:"state"`
	Phase          string          `json:"phase"`
	ProgressPct    int             `json:"progressPct"`
	ExitCode       *int            `json:"exitCode,omitempty"`
	ErrorClass     string          `json:"errorClass,omitempty"`
	ErrorSummary   string          `json:"errorSummary,omitempty"`
	NextActionHint string          `json:"nextActionHint,omitempty"`
	RootCauseLines []string        `json:"rootCauseLines,omitempty"`
	TailLines      []string        `json:"tailLines,omitempty"`
	Artifacts      []ArtifactEntry `json:"artifacts,omitempty"`
	SourceDigest   string          `json:"sourceDigest,omitempty"`
	Pinned         bool            `json:"pinned"`
	WarningCount   int             `json:"warningCount"`
	ErrorCount     int             `json:"errorCount"`
	TotalElapsedMs int64           `json:"totalElapsedMs"`
	TriggeredBy    string          `json:"triggeredBy,omitempty"`
	LastSeq        int64           `json:"lastSeq"`
	TimedOutWait   bool            `json:"timedOutWaiting,omitempty"`
}

// GitPatchBuildRequest launches a build on an existing Git project by applying a WIP binary patch
// (and optional sensitive-filtered untracked tar.gz) on top of BaseCommit — no garbage WIP commits needed.
type GitPatchBuildRequest struct {
	ProjectID         string `json:"projectId"`
	BaseCommit        string `json:"baseCommit"`
	PatchBase64       string `json:"patchBase64,omitempty"`
	UntrackedTarGzB64 string `json:"untrackedTarGzBase64,omitempty"`
	GitBranch         string `json:"gitBranch,omitempty"`
	TriggeredBy       string `json:"triggeredBy,omitempty"`
	IdempotencyKey    string `json:"idempotencyKey,omitempty"`
	WaitSeconds       int    `json:"waitSeconds,omitempty"`
}

// DirectTarBuildRequest launches a one-way non-Git build from a pre-filtered tar.gz archive.
type DirectTarBuildRequest struct {
	ProjectID      string `json:"projectId"`
	TarGzBase64    string `json:"tarGzBase64"`
	SourceDigest   string `json:"sourceDigest,omitempty"`
	FileCount      int    `json:"fileCount,omitempty"`
	TotalBytes     int64  `json:"totalBytes,omitempty"`
	TriggeredBy    string `json:"triggeredBy,omitempty"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
	WaitSeconds    int    `json:"waitSeconds,omitempty"`
}

// StartBuildRequest triggers an async build (optionally waiting up to WaitSeconds for Agents).
type StartBuildRequest struct {
	ProjectID      string `json:"projectId"`
	GitRef         string `json:"gitRef,omitempty"` // optional ref/commit override for git_remote
	TriggeredBy    string `json:"triggeredBy,omitempty"`
	CleanCache     bool   `json:"cleanCache,omitempty"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
	WaitSeconds    int    `json:"waitSeconds,omitempty"`
}

// HostProbeResult reports remote environment capabilities and disk headroom.
type HostProbeResult struct {
	HostID          string            `json:"hostId"`
	HostName        string            `json:"hostName"`
	Backend         string            `json:"backend"`
	Reachable       bool              `json:"reachable"`
	Error           string            `json:"error,omitempty"`
	OS              string            `json:"os,omitempty"`
	OsID            string            `json:"osId,omitempty"`
	Arch            string            `json:"arch,omitempty"`
	Libc            string            `json:"libc,omitempty"`
	AndroidSDK      string            `json:"androidSdk,omitempty"`
	CPUCores        int               `json:"cpuCores,omitempty"`
	MemTotalMB      int64             `json:"memTotalMB,omitempty"`
	MemAvailMB      int64             `json:"memAvailMB,omitempty"`
	RemoteBaseDir   string            `json:"remoteBaseDir,omitempty"`
	DiskTotalMB     int64             `json:"diskTotalMB,omitempty"`
	DiskFreeMB      int64             `json:"diskFreeMB,omitempty"`
	DiskUsedPct     int               `json:"diskUsedPct,omitempty"`
	HostFingerprint   string            `json:"hostFingerprint,omitempty"`
	DockerDaemonOK    bool              `json:"dockerDaemonOk,omitempty"`
	DockerDaemonError string            `json:"dockerDaemonError,omitempty"`
	DockerRootless    bool              `json:"dockerRootless,omitempty"`
	DockerBuildx      string            `json:"dockerBuildx,omitempty"`
	DockerBuildKitGC  bool              `json:"dockerBuildKitGc,omitempty"`
	DockerDiskSummary string            `json:"dockerDiskSummary,omitempty"`
	Tools             map[string]string `json:"tools,omitempty"`
	ElapsedMs       int64             `json:"elapsedMs"`
	CheckedAt       time.Time         `json:"checkedAt"`
}

// GcResult reports remote workspace cleanup results.
type GcResult struct {
	HostID       string    `json:"hostId"`
	HostName     string    `json:"hostName"`
	DryRun       bool      `json:"dryRun"`
	Success      bool      `json:"success"`
	RemovedJobs       int       `json:"removedJobs"`
	ReclaimedMB       int64     `json:"reclaimedMB"`
	DiskFreeMB        int64     `json:"diskFreeMB"`
	DockerPruned      bool      `json:"dockerPruned,omitempty"`
	DockerDanglingCnt int       `json:"dockerDanglingCount,omitempty"`
	Output            string    `json:"output"`
	Error        string    `json:"error,omitempty"`
	ExecutedAt   time.Time `json:"executedAt"`
}

// BaselineStats tracks historical build metrics for regression detection & recovery alerts.
type BaselineStats struct {
	ProjectID           string    `json:"projectId"`
	SuccessCount        int       `json:"successCount"`
	ConsecutiveFailures int       `json:"consecutiveFailures"`
	LastState           string    `json:"lastState"`
	RecentDurationsMs   []int64   `json:"recentDurationsMs,omitempty"`
	MedianDurationMs    int64     `json:"medianDurationMs"`
	MedianWarnings      int       `json:"medianWarnings"`
	LastSuccessAt       *time.Time `json:"lastSuccessAt,omitempty"`
	LastFailureAt       *time.Time `json:"lastFailureAt,omitempty"`
	UpdatedAt           time.Time `json:"updatedAt"`
}

// Capabilities describes local tool availability and host interop status.
type Capabilities struct {
	Tools             map[string]string `json:"tools"`
	NotifyConfigured  bool              `json:"notifyConfigured"`
	HostBrokerEnabled bool              `json:"hostBrokerEnabled"`
	SupportedBackends []string          `json:"supportedBackends"`
	StateDir          string            `json:"stateDir"`
	CheckedAt         time.Time         `json:"checkedAt"`
}

// BrokerRemoteHostSummary mirrors the safe DTO from LWT host broker (zero secrets).
type BrokerRemoteHostSummary struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Host               string `json:"host"`
	Port               int    `json:"port"`
	Protocol           string `json:"protocol"`
	Username           string `json:"username"`
	AuthType           string `json:"authType"`
	HostKeyFingerprint string `json:"hostKeyFingerprint,omitempty"`
	Tags               string `json:"tags,omitempty"`
}

// BrokerNodeSummary mirrors the safe DTO from LWT managed node broker (zero tokens).
type BrokerNodeSummary struct {
	ID       string `json:"id"`
	NodeID   string `json:"nodeId"`
	Name     string `json:"name"`
	Endpoint string `json:"endpoint"`
	Tags     string `json:"tags,omitempty"`
}

// WatchProjectStatus summarizes file-watch auto-build status.
type WatchProjectStatus struct {
	ProjectID    string     `json:"projectId"`
	ProjectName  string     `json:"projectName"`
	Enabled      bool       `json:"enabled"`
	DebounceMs   int        `json:"debounceMs"`
	LastHash     string     `json:"lastHash,omitempty"`
	LastTrigger  *time.Time `json:"lastTrigger,omitempty"`
	TriggerCount int        `json:"triggerCount"`
}

// --- Per-job build audit schema (stateDir/audits/<jobId>.json) ---

// BuildAuditRecord is the authoritative immutable-ish audit record written atomically
// when a build job reaches a terminal state. New optional fields must use omitempty
// so older records remain readable.
type BuildAuditRecord struct {
	SchemaVersion int                   `json:"schemaVersion"`
	JobID         string                `json:"jobId"`
	ProjectID     string                `json:"projectId,omitempty"`
	HostID        string                `json:"hostId,omitempty"`
	State         string                `json:"state,omitempty"`
	ExitCode      *int                  `json:"exitCode,omitempty"`
	ErrorClass    string                `json:"errorClass,omitempty"`
	StartedAt     *time.Time            `json:"startedAt,omitempty"`
	FinishedAt    *time.Time            `json:"finishedAt,omitempty"`
	DurationMs    BuildAuditTiming      `json:"durationMs"`
	Source        BuildAuditSource      `json:"source"`
	Environment   BuildAuditEnvironment `json:"environment"`
	Artifacts     []BuildAuditArtifact  `json:"artifacts,omitempty"`
	Tests         BuildAuditTests       `json:"tests"`
	Resources     *ResourceSummary      `json:"resources,omitempty"`
	Logs          *BuildLogAuditMeta    `json:"logs,omitempty"`
	Audit         BuildAuditAccuracy    `json:"audit"`
}

// BuildAuditTiming captures total and per-phase elapsed milliseconds.
type BuildAuditTiming struct {
	Total   int64            `json:"total"`
	ByPhase map[string]int64 `json:"byPhase,omitempty"`
}

// BuildAuditSource summarizes the synchronized source tree identity.
type BuildAuditSource struct {
	GitCommit    string `json:"gitCommit,omitempty"`
	GitBranch    string `json:"gitBranch,omitempty"`
	GitDirty     bool   `json:"gitDirty,omitempty"`
	SourceDigest string `json:"sourceDigest,omitempty"`
	SourceFiles  int    `json:"sourceFiles,omitempty"`
	SourceBytes  int64  `json:"sourceBytes,omitempty"`
}

// BuildAuditDocker summarizes Docker/BuildKit capability on the build host.
type BuildAuditDocker struct {
	DaemonOK   bool   `json:"daemonOk"`
	Rootless   bool   `json:"rootless,omitempty"`
	Buildx     string `json:"buildx,omitempty"`
	BuildKitGC bool   `json:"buildkitGc,omitempty"`
}

// BuildAuditEnvironment captures remote environment and toolchain fingerprints.
type BuildAuditEnvironment struct {
	OS               string            `json:"os,omitempty"`
	OsID             string            `json:"osId,omitempty"`
	Kernel           string            `json:"kernel,omitempty"`
	Arch             string            `json:"arch,omitempty"`
	Libc             string            `json:"libc,omitempty"`
	CPUCores         int               `json:"cpuCores,omitempty"`
	MemTotalMB       int64             `json:"memTotalMB,omitempty"`
	DiskTotalMB      int64             `json:"diskTotalMB,omitempty"`
	DiskFreeMBBefore int64             `json:"diskFreeMBBefore,omitempty"`
	DiskFreeMBAfter  int64             `json:"diskFreeMBAfter,omitempty"`
	HostFingerprint  string            `json:"hostFingerprint,omitempty"`
	Tools            map[string]string `json:"tools,omitempty"`
	Docker           BuildAuditDocker  `json:"docker"`
}

// BuildAuditArtifact records one verified build artifact.
type BuildAuditArtifact struct {
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	SHA256   string `json:"sha256,omitempty"`
	Exists   bool   `json:"exists"`
	Verified bool   `json:"verified"`
}

// BuildAuditTests records the optional test-step outcome.
type BuildAuditTests struct {
	Configured bool  `json:"configured"`
	ExitCode   int   `json:"exitCode,omitempty"`
	ElapsedMs  int64 `json:"elapsedMs,omitempty"`
	Passed     bool  `json:"passed,omitempty"`
}

// ResourceSample is one line of audits/<jobId>.resources.ndjson.
type ResourceSample struct {
	Seq          int64     `json:"seq"`
	TS           time.Time `json:"ts"`
	CPUPct       float64   `json:"cpuPct,omitempty"`
	MemUsedMB    int64     `json:"memUsedMB,omitempty"`
	MemAvailMB   int64     `json:"memAvailMB,omitempty"`
	Load1        float64   `json:"load1,omitempty"`
	DiskFreeMB   int64     `json:"diskFreeMB,omitempty"`
	IOReadBytes  int64     `json:"ioReadBytes,omitempty"`
	IOWriteBytes int64     `json:"ioWriteBytes,omitempty"`
}

// ResourceCPU summarizes CPU utilization samples.
type ResourceCPU struct {
	Cores             int     `json:"cores,omitempty"`
	PeakUtilizationPct float64 `json:"peakUtilizationPct,omitempty"`
	Load1Peak         float64 `json:"load1Peak,omitempty"`
}

// ResourceMemory summarizes memory pressure samples.
type ResourceMemory struct {
	PeakUsedMB      int64 `json:"peakUsedMB,omitempty"`
	PeakAvailableMB int64 `json:"peakAvailableMB,omitempty"`
}

// ResourceDisk summarizes disk usage and I/O samples.
type ResourceDisk struct {
	UsedPctPeak  float64 `json:"usedPctPeak,omitempty"`
	ReadBytes    int64   `json:"readBytes,omitempty"`
	WriteBytes   int64   `json:"writeBytes,omitempty"`
	FreeMBStart  int64   `json:"freeMBStart,omitempty"`
	FreeMBEnd    int64   `json:"freeMBEnd,omitempty"`
}

// ResourceCGroup summarizes cgroup peak counters when available.
type ResourceCGroup struct {
	Version         string `json:"version,omitempty"`
	MemoryPeakBytes int64  `json:"memoryPeakBytes,omitempty"`
}

// ResourceSummary aggregates the resource sampling stream for a job.
type ResourceSummary struct {
	Available        bool           `json:"available"`
	SampleIntervalMs int64          `json:"sampleIntervalMs,omitempty"`
	Note             string         `json:"note,omitempty"`
	CPU              ResourceCPU    `json:"cpu"`
	Memory           ResourceMemory `json:"memory"`
	Disk             ResourceDisk   `json:"disk"`
	CGroup           ResourceCGroup `json:"cgroup"`
}

// BuildLogAuditMeta summarizes the redacted build log artifact without copying it.
type BuildLogAuditMeta struct {
	BuildLogBytes  int64  `json:"buildLogBytes,omitempty"`
	BuildLogSha256 string `json:"buildLogSha256,omitempty"`
	TailLines      int    `json:"tailLines,omitempty"`
	Redacted       bool   `json:"redacted"`
	Truncated      bool   `json:"truncated,omitempty"`
	RedactionState string `json:"redactionStatus,omitempty"`
}

// BuildAuditAccuracy reports whether the audit record itself is complete or degraded.
type BuildAuditAccuracy struct {
	Status         string   `json:"status"` // complete | partial | degraded
	Degraded       bool     `json:"degraded,omitempty"`
	MissingFields  []string `json:"missingFields,omitempty"`
	Warnings       []string `json:"warnings,omitempty"`
}
