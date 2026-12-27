package model

import "time"

// RiskLevel defines how a finding is classified and guarded.
type RiskLevel string

const (
	RiskSafe   RiskLevel = "safe"   // Safely re-downloadable caches.
	RiskReview RiskLevel = "review" // User-decision items: build artifacts, conflicts, core dumps, old backups/versions.
	RiskGuide  RiskLevel = "guide"  // Large archives/backups: identify and guide only; never delete via plan.
	RiskInfo   RiskLevel = "info"   // Advisory diagnostic observations.
)

// ActionType defines what a rule recommends or allows.
type ActionType string

const (
	ActionDeleteContents ActionType = "delete_contents" // Keep directory, delete its contents.
	ActionDelete         ActionType = "delete"          // Remove file or directory.
	ActionGuideOnly      ActionType = "guide_only"      // Surface guidance and reference commands only.
	ActionReportOnly     ActionType = "report_only"     // Read-only governance hint.
)

// MountInfo represents a detected filesystem mount point.
type MountInfo struct {
	MountPoint string `json:"mountPoint"`
	Source     string `json:"source"`
	FSType     string `json:"fsType"`
	Options    string `json:"options"`
	Kind       string `json:"kind"` // local | network | pseudo
	ReadOnly   bool   `json:"readOnly"`
	TotalBytes uint64 `json:"totalBytes"`
	UsedBytes  uint64 `json:"usedBytes"`
	AvailBytes uint64 `json:"availBytes"`
	UsePercent int    `json:"usePercent"`
	InodePct   int    `json:"inodePct"`
}

// CapabilityReport describes runtime environment visibility and constraints.
type CapabilityReport struct {
	OS                   string      `json:"os"`
	Arch                 string      `json:"arch"`
	GoVersion            string      `json:"goVersion"`
	IsContainer          bool        `json:"isContainer"`
	SharesHostPID        bool        `json:"sharesHostPid"`
	HasNsenter           bool        `json:"hasNsenter"`
	ViewScope            string      `json:"viewScope"` // host | container_isolated
	ViewScopeNote        string      `json:"viewScopeNote"`
	DockerSocketPath     string      `json:"dockerSocketPath"`
	DockerReachable      bool        `json:"dockerReachable"`
	DockerVersion        string      `json:"dockerVersion,omitempty"`
	DockerError          string      `json:"dockerError,omitempty"`
	RootMount            *MountInfo  `json:"rootMount,omitempty"`
	LocalMounts          []MountInfo `json:"localMounts"`
	GuideTargetMounts    []MountInfo `json:"guideTargetMounts"` // Writable network/external mounts for user reference only.
	HostInspectCommands  []string    `json:"hostInspectCommands"`
	NotifyConfigured     bool        `json:"notifyConfigured"`
	DetectedAt           time.Time   `json:"detectedAt"`
}

// Rule defines a declarative cleanup/diagnostic rule.
type Rule struct {
	ID              string     `json:"id"`
	Category        string     `json:"category"`
	Title           string     `json:"title"`
	Description     string     `json:"description"`
	RiskLevel       RiskLevel  `json:"riskLevel"`
	Action          ActionType `json:"action"`
	Enabled         bool       `json:"enabled"`
	Roots           []string   `json:"roots"`
	MaxDepth        int        `json:"maxDepth"`
	MinAgeDays      int        `json:"minAgeDays"`
	MinSizeBytes    int64      `json:"minSizeBytes"`
	Strategy        string     `json:"strategy"` // path_suffix | name_exact | name_glob | core_dump | version_releases | archive_dir
	Patterns        []string   `json:"patterns"`
	SiblingMarkers  []string   `json:"siblingMarkers,omitempty"` // kondo-style project root markers.
	ExcludeSubstr   []string   `json:"excludeSubstr,omitempty"`
	OptimizationTip string     `json:"optimizationTip,omitempty"`
}

// RuleOverride stores user-adjustable fields persisted in storage/rules.custom.json.
type RuleOverride struct {
	ID          string   `json:"id"`
	Enabled     *bool    `json:"enabled,omitempty"`
	MinAgeDays  *int     `json:"minAgeDays,omitempty"`
	CustomRoots []string `json:"customRoots,omitempty"`
}

// Finding represents a single discovered issue/candidate item.
type Finding struct {
	ID               string     `json:"id"`
	RuleID           string     `json:"ruleId"`
	Category         string     `json:"category"`
	Title            string     `json:"title"`
	Path             string     `json:"path"`
	RiskLevel        RiskLevel  `json:"riskLevel"`
	Action           ActionType `json:"action"`
	Selectable       bool       `json:"selectable"`
	ApparentBytes    int64      `json:"apparentBytes"`
	ReclaimableBytes int64      `json:"reclaimableBytes"` // Block-based, inode-deduplicated estimate.
	FileCount        int        `json:"fileCount"`
	HardlinkSkipped  int        `json:"hardlinkSkipped"`
	SharedHardlinks  int        `json:"sharedHardlinks"`
	IsDir            bool       `json:"isDir"`
	ModifiedAt       time.Time  `json:"modifiedAt"`
	Reason           string     `json:"reason"`
	Guidance         string     `json:"guidance,omitempty"`
	SuggestedCmds    []string   `json:"suggestedCmds,omitempty"`
	Warning          string     `json:"warning,omitempty"`
}

// ScanSummary aggregates findings by risk level.
type ScanSummary struct {
	TotalFindings      int   `json:"totalFindings"`
	SafeCount          int   `json:"safeCount"`
	SafeBytes          int64 `json:"safeBytes"`
	ReviewCount        int   `json:"reviewCount"`
	ReviewBytes        int64 `json:"reviewBytes"`
	GuideCount         int   `json:"guideCount"`
	GuideBytes         int64 `json:"guideBytes"`
	InfoCount          int   `json:"infoCount"`
	VisibleRootBytes   int64 `json:"visibleRootBytes"`
	DiskTotalBytes     int64 `json:"diskTotalBytes"`
	DiskUsedBytes      int64 `json:"diskUsedBytes"`
	DiskAvailBytes     int64 `json:"diskAvailBytes"`
	DiskUsePercent     int   `json:"diskUsePercent"`
	HostGapBytes       int64 `json:"hostGapBytes"` // Positive when container sees less than df used.
	DedupReclaimBytes  int64 `json:"dedupReclaimBytes"`
}

// ScanProgress reports live progress for an asynchronous scan task.
type ScanProgress struct {
	ScanID        string `json:"scanId"`
	Status        string `json:"status"` // queued | running | completed | cancelled | failed
	CurrentRule   string `json:"currentRule,omitempty"`
	CurrentIndex  int    `json:"currentIndex"`
	TotalRules    int    `json:"totalRules"`
	FindingsSoFar int    `json:"findingsSoFar"`
	Percent       int    `json:"percent"`
	ElapsedMs     int64  `json:"elapsedMs"`
	Message       string `json:"message,omitempty"`
}

// ScanTaskView wraps an async scan task's state, progress, and final report.
type ScanTaskView struct {
	Progress ScanProgress `json:"progress"`
	Report   *ScanReport  `json:"report,omitempty"`
}

// DuplicateRequest configures an on-demand two-stage SHA-256 duplicate scan.
type DuplicateRequest struct {
	Roots        []string `json:"roots"`
	MinSizeBytes int64    `json:"minSizeBytes"`
	MaxFiles     int      `json:"maxFiles"`
}

// DuplicateFile represents one file inside a duplicate group.
type DuplicateFile struct {
	Path       string    `json:"path"`
	SizeBytes  int64     `json:"sizeBytes"`
	ModifiedAt time.Time `json:"modifiedAt"`
	Inode      uint64    `json:"inode"`
}

// DuplicateGroup groups identical files (same SHA-256, distinct inodes).
type DuplicateGroup struct {
	Hash             string          `json:"hash"`
	SizeBytes        int64           `json:"sizeBytes"`
	WastedBytes      int64           `json:"wastedBytes"` // (len(files)-1) * sizeBytes
	Files            []DuplicateFile `json:"files"`
}

// DuplicateReport summarizes an on-demand read-only duplicate scan.
type DuplicateReport struct {
	StartedAt        time.Time        `json:"startedAt"`
	FinishedAt       time.Time        `json:"finishedAt"`
	DurationMs       int64            `json:"durationMs"`
	ScannedFiles     int              `json:"scannedFiles"`
	HashedCandidates int              `json:"hashedCandidates"`
	TotalWastedBytes int64            `json:"totalWastedBytes"`
	HardlinkSkipped  int              `json:"hardlinkSkipped"`
	Truncated        bool             `json:"truncated"`
	Groups           []DuplicateGroup `json:"groups"`
}

// ScanReport is the output of one scan run.
type ScanReport struct {
	ID           string           `json:"id"`
	Status       string           `json:"status"` // completed | failed
	StartedAt    time.Time        `json:"startedAt"`
	FinishedAt   time.Time        `json:"finishedAt"`
	DurationMs   int64            `json:"durationMs"`
	Capabilities CapabilityReport `json:"capabilities"`
	Summary      ScanSummary      `json:"summary"`
	Findings     []Finding        `json:"findings"`
	Errors       []string         `json:"errors,omitempty"`
}

// DockerAudit reports read-only disk usage from Docker Engine API.
type DockerAudit struct {
	Reachable               bool      `json:"reachable"`
	SocketPath              string    `json:"socketPath"`
	Version                 string    `json:"version,omitempty"`
	Error                   string    `json:"error,omitempty"`
	ImagesCount             int       `json:"imagesCount"`
	ImagesTotalBytes        int64     `json:"imagesTotalBytes"`
	DanglingImagesCount     int       `json:"danglingImagesCount"`
	DanglingImagesBytes     int64     `json:"danglingImagesBytes"`
	UnusedImagesCount       int       `json:"unusedImagesCount"`
	UnusedImagesBytes       int64     `json:"unusedImagesBytes"`
	ContainersCount         int       `json:"containersCount"`
	StoppedContainers       int       `json:"stoppedContainers"`
	ContainersRWBytes       int64     `json:"containersRwBytes"`
	VolumesCount            int       `json:"volumesCount"`
	UnusedVolumesCount      int       `json:"unusedVolumesCount"`
	UnusedAnonVolumesCount  int       `json:"unusedAnonVolumesCount"`
	UnusedAnonVolumesBytes  int64     `json:"unusedAnonVolumesBytes"`
	UnusedNamedVolumesCount int       `json:"unusedNamedVolumesCount"`
	VolumesTotalBytes       int64     `json:"volumesTotalBytes"`
	BuildCacheCount         int       `json:"buildCacheCount"`
	BuildCacheTotalBytes    int64     `json:"buildCacheTotalBytes"`
	BuildCacheReclaim       int64     `json:"buildCacheReclaimBytes"`
	AuditedAt               time.Time `json:"auditedAt"`
}

// DockerPruneRequest specifies user-selected Docker prune targets.
type DockerPruneRequest struct {
	Target          string `json:"target"` // dangling_images | unused_images | build_cache | stopped_containers | anonymous_volumes
	KeepStorageGB   int    `json:"keepStorageGb,omitempty"`
	ConfirmAccepted bool   `json:"confirmAccepted"`
}

// ProcessSwapItem describes a process consuming Swap/RSS memory.
type ProcessSwapItem struct {
	PID       int    `json:"pid"`
	Name      string `json:"name"`
	SwapBytes int64  `json:"swapBytes"`
	RSSBytes  int64  `json:"rssBytes"`
}

// StaleProcessHint highlights potentially duplicate or long-running idle helper processes.
type StaleProcessHint struct {
	Category string `json:"category"`
	Count    int    `json:"count"`
	Summary  string `json:"summary"`
	Tip      string `json:"tip"`
}

// RuntimeDiagnostics summarizes live host/container CPU load, memory/swap pressure, and process hints.
type RuntimeDiagnostics struct {
	CollectedAt     time.Time          `json:"collectedAt"`
	Load1           float64            `json:"load1"`
	Load5           float64            `json:"load5"`
	Load15          float64            `json:"load15"`
	MemTotalBytes   int64              `json:"memTotalBytes"`
	MemAvailBytes   int64              `json:"memAvailBytes"`
	SwapTotalBytes  int64              `json:"swapTotalBytes"`
	SwapUsedBytes   int64              `json:"swapUsedBytes"`
	SwapUsePercent  int                `json:"swapUsePercent"`
	TopSwap         []ProcessSwapItem  `json:"topSwap"`
	ProcessHints    []StaleProcessHint `json:"processHints,omitempty"`
}

// DockerPruneResult reports reclaimed bytes from Docker API prune.
type DockerPruneResult struct {
	Target         string    `json:"target"`
	SpaceReclaimed int64     `json:"spaceReclaimed"`
	ItemsDeleted   int       `json:"itemsDeleted"`
	ExecutedAt     time.Time `json:"executedAt"`
	Message        string    `json:"message"`
}

// PlanItem is one validated action inside a dry-run cleanup plan.
type PlanItem struct {
	FindingID        string     `json:"findingId"`
	RuleID           string     `json:"ruleId"`
	Path             string     `json:"path"`
	RiskLevel        RiskLevel  `json:"riskLevel"`
	Action           ActionType `json:"action"`
	EstimatedBytes   int64      `json:"estimatedBytes"`
	IsDir            bool       `json:"isDir"`
	OpenFileWarning  string     `json:"openFileWarning,omitempty"`
}

// CleanupPlan represents an immutable dry-run plan bound to an args hash and TTL.
type CleanupPlan struct {
	ID             string     `json:"id"`
	ScanID         string     `json:"scanId"`
	ArgsHash       string     `json:"argsHash"`
	Status         string     `json:"status"` // pending | applied | expired | failed
	CreatedAt      time.Time  `json:"createdAt"`
	ExpiresAt      time.Time  `json:"expiresAt"`
	TotalEstimated int64      `json:"totalEstimatedBytes"`
	Items          []PlanItem `json:"items"`
	Rejected       []string   `json:"rejected,omitempty"`
}

// ApplyItemResult records the outcome of one executed plan item.
type ApplyItemResult struct {
	Path           string `json:"path"`
	Action         string `json:"action"`
	OK             bool   `json:"ok"`
	ReclaimedBytes int64  `json:"reclaimedBytes"`
	FilesRemoved   int    `json:"filesRemoved"`
	Error          string `json:"error,omitempty"`
}

// AuditEntry persists an execution record in storage/audit.jsonl.
type AuditEntry struct {
	ID             string            `json:"id"`
	Kind           string            `json:"kind"` // plan_apply | docker_prune
	PlanID         string            `json:"planId,omitempty"`
	StartedAt      time.Time         `json:"startedAt"`
	FinishedAt     time.Time         `json:"finishedAt"`
	TotalReclaimed int64             `json:"totalReclaimedBytes"`
	Succeeded      int               `json:"succeeded"`
	Failed         int               `json:"failed"`
	Items          []ApplyItemResult `json:"items"`
	Note           string            `json:"note,omitempty"`
}

// MonitorConfig controls optional low-frequency read-only watermark monitoring.
type MonitorConfig struct {
	Enabled         bool `json:"enabled"`
	IntervalSec     int  `json:"intervalSec"`
	HighWatermark   int  `json:"highWatermark"`   // Alert threshold %.
	LowWatermark    int  `json:"lowWatermark"`    // Reset hysteresis %.
	CooldownSec     int  `json:"cooldownSec"`
	NotifyOnHigh    bool `json:"notifyOnHigh"`
}

// MonitorStatus reports the current state of the read-only monitor loop.
type MonitorStatus struct {
	Config        MonitorConfig `json:"config"`
	AlertActive   bool          `json:"alertActive"`
	LastRunAt     *time.Time    `json:"lastRunAt,omitempty"`
	LastDiskPct   int           `json:"lastDiskPct"`
	LastAlertAt   *time.Time    `json:"lastAlertAt,omitempty"`
	LastAlertMsg  string        `json:"lastAlertMsg,omitempty"`
}
