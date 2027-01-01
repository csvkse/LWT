package domain

import "time"

// Capability enumerates the five distinct provider/resource capabilities.
type Capability string

const (
	CapSearch   Capability = "search"
	CapPreview  Capability = "preview"
	CapJump     Capability = "jump"
	CapDownload Capability = "download"
	CapConvert  Capability = "convert"
)

// RightsStatus classifies resource usage permissions.
type RightsStatus string

const (
	RightsPublicDomain RightsStatus = "public-domain"
	RightsOpenAccess   RightsStatus = "open-access"
	RightsLicensed     RightsStatus = "licensed"
	RightsUnknown      RightsStatus = "unknown"
)

// TypeField describes one metadata property of a resource type.
type TypeField struct {
	Key      string   `json:"key"`
	Label    string   `json:"label"`
	Type     string   `json:"type"`
	Values   []string `json:"values,omitempty"`
	Required bool     `json:"required,omitempty"`
	Filter   bool     `json:"filter,omitempty"`
}

// ResourceType describes a registered resource category.
type ResourceType struct {
	Extends     string      `json:"extends,omitempty"`
	Fields      []TypeField `json:"fields,omitempty"`
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Description string      `json:"description"`
}

// DefaultResourceTypes returns the built-in resource type registry.
func DefaultResourceTypes() []ResourceType {
	return []ResourceType{
		{ID: "standard", Name: "标准规范"},
		{ID: "paper", Name: "学术论文"},
		{ID: "policy", Name: "政策公告"},
		{ID: "law", Name: "法规相关（标题初筛）"},
		{ID: "software", Name: "软件设计"},

		{ID: "ancient-book", Name: "古籍", Description: "公开古籍、经史子集与校注本"},
		{ID: "ebook", Name: "电子书", Description: "公版与开放授权电子书（TXT/EPUB 等）"},
		{ID: "poetry", Name: "诗词", Description: "古典诗词与结构化诗集数据集"},
		{ID: "document", Name: "文档", Description: "公开技术文档、百科条目与参考资料"},
	}
}

// Format describes a downloadable or previewable representation of a Resource.
type Format struct {
	FormatID     string `json:"formatId"`
	Label        string `json:"label"`
	MIME         string `json:"mime"`
	Encoding     string `json:"encoding,omitempty"`
	Size         int64  `json:"size,omitempty"`
	Checksum     string `json:"checksum,omitempty"`
	ChecksumAlgo string `json:"checksumAlgo,omitempty"`
	Downloadable bool   `json:"downloadable"`
	Previewable  bool   `json:"previewable"`
}

// Resource is the unified item contract across all providers.
type Resource struct {
	ID           string            `json:"id"`
	SourceID     string            `json:"sourceId"`
	ExternalID   string            `json:"externalId"`
	Type         string            `json:"type"`
	Title        string            `json:"title"`
	Authors      []string          `json:"authors"`
	Language     string            `json:"language"`
	Edition      string            `json:"edition,omitempty"`
	GroupKey     string            `json:"groupKey,omitempty"`
	DetailURL    string            `json:"detailUrl,omitempty"`
	Formats      []Format          `json:"formats"`
	RightsStatus RightsStatus      `json:"rightsStatus"`
	License      string            `json:"license,omitempty"`
	Capabilities []Capability      `json:"capabilities"`
	Metadata     map[string]string `json:"metadata,omitempty"`
}

// ProviderLimits defines per-source rate, timeout, cache, and size budgets.
type ProviderLimits struct {
	TimeoutSec       int   `json:"timeoutSec,omitempty"`
	RPS              int   `json:"rps,omitempty"`
	CacheTTLSec      int   `json:"cacheTtlSec,omitempty"`
	MaxResponseBytes int64 `json:"maxResponseBytes,omitempty"`
	MaxFileBytes     int64 `json:"maxFileBytes,omitempty"`
}

// WithDefaults fills unset limit fields with safe defaults.
func (l ProviderLimits) WithDefaults() ProviderLimits {
	out := l
	if out.TimeoutSec <= 0 {
		out.TimeoutSec = 12
	}
	if out.RPS <= 0 {
		out.RPS = 1
	}
	if out.CacheTTLSec <= 0 {
		out.CacheTTLSec = 900 // 15 minutes
	}
	if out.MaxResponseBytes <= 0 {
		out.MaxResponseBytes = 10 * 1024 * 1024 // 10 MiB
	}
	if out.MaxFileBytes <= 0 {
		out.MaxFileBytes = 100 * 1024 * 1024 // 100 MiB
	}
	return out
}

// SourceConfig is the declarative JSON schema for a resource provider.
type SourceConfig struct {
	SchemaVersion int               `json:"schemaVersion"`
	ID            string            `json:"id"`
	Name          string            `json:"name"`
	Description   string            `json:"description,omitempty"`
	Adapter       string            `json:"adapter"`
	Enabled       bool              `json:"enabled"`
	Builtin       bool              `json:"builtin,omitempty"`
	ResourceTypes []string          `json:"resourceTypes"`
	Capabilities  []Capability      `json:"capabilities"`
	RightsStatus  RightsStatus      `json:"rightsStatus,omitempty"`
	License       string            `json:"license,omitempty"`
	Limits        ProviderLimits    `json:"limits,omitempty"`
	AllowedHosts  []string          `json:"allowedHosts,omitempty"`
	BaseURL       string            `json:"baseUrl,omitempty"`
	Path          string            `json:"path,omitempty"`
	Query         map[string]string `json:"query,omitempty"`
	ItemsPath     string            `json:"itemsPath,omitempty"`
	Mapping       map[string]string `json:"mapping,omitempty"`
	Headers       map[string]string `json:"headers,omitempty"`
	CredentialRef string            `json:"credentialRef,omitempty"`
	Options       map[string]string `json:"options,omitempty"`
}

// ProviderInfo is the public runtime metadata for a registered provider.
type ProviderInfo struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	Description   string         `json:"description"`
	Adapter       string         `json:"adapter"`
	Enabled       bool           `json:"enabled"`
	Builtin       bool           `json:"builtin"`
	ResourceTypes []string       `json:"resourceTypes"`
	Capabilities  []Capability   `json:"capabilities"`
	RightsStatus  RightsStatus   `json:"rightsStatus"`
	License       string         `json:"license,omitempty"`
	Limits        ProviderLimits `json:"limits"`
	AllowedHosts  []string       `json:"allowedHosts,omitempty"`
	LastSyncAt    *time.Time       `json:"lastSyncAt,omitempty"`
	LastHealth    *HealthStatus    `json:"lastHealth,omitempty"`
	FullIndex     *FullIndexStatus `json:"fullIndex,omitempty"`
}

// FullIndexStatus reports incremental multi-shard indexing progress (e.g. full Tang/Song poetry).
type FullIndexStatus struct {
	ProviderID       string     `json:"providerId"`
	Supported        bool       `json:"supported"`
	Enabled          bool       `json:"enabled"`
	State            string     `json:"state"` // idle, discovering, indexing, paused, completed, error
	DiscoveredShards int        `json:"discoveredShards"`
	CompletedShards  int        `json:"completedShards"`
	FailedShards     int        `json:"failedShards"`
	TotalItems       int        `json:"totalItems"`
	CurrentShard     string     `json:"currentShard,omitempty"`
	LastError        string     `json:"lastError,omitempty"`
	UpdatedAt        *time.Time `json:"updatedAt,omitempty"`
}

// HealthStatus reports provider availability.
type HealthStatus struct {
	Healthy   bool      `json:"healthy"`
	Status    string    `json:"status"`
	Message   string    `json:"message,omitempty"`
	LatencyMs int64     `json:"latencyMs"`
	CheckedAt time.Time `json:"checkedAt"`
}

// SyncResult describes the result of synchronizing a provider's local index.
type SyncResult struct {
	ProviderID  string    `json:"providerId"`
	CommitSHA   string    `json:"commitSha,omitempty"`
	TreeSHA     string    `json:"treeSha,omitempty"`
	ItemCount   int       `json:"itemCount"`
	Truncated   bool      `json:"truncated,omitempty"`
	Updated     bool      `json:"updated"`
	SyncedAt    time.Time `json:"syncedAt"`
	Description string    `json:"description,omitempty"`
}

// SearchQuery carries user filter criteria.
type SearchQuery struct {
	Filters   map[string]string `json:"filters,omitempty"`
	Keyword   string            `json:"keyword"`
	Type      string            `json:"type,omitempty"`
	SourceIDs []string          `json:"sourceIds,omitempty"`
	Format    string            `json:"format,omitempty"`
	Language  string            `json:"language,omitempty"`
	Cursor    string            `json:"cursor,omitempty"`
	Limit     int               `json:"limit,omitempty"`
}

// SearchPage is a single provider's search response page.
type SearchPage struct {
	Items      []Resource `json:"items"`
	NextCursor string     `json:"nextCursor,omitempty"`
	Total      int        `json:"total,omitempty"`
}

// SourceSearchStatus tracks per-source progress inside a federated search session.
type SourceSearchStatus struct {
	SourceID   string     `json:"sourceId"`
	SourceName string     `json:"sourceName"`
	Status     string     `json:"status"` // pending, ok, empty, timeout, error, cancelled
	Items      []Resource `json:"items"`
	NextCursor string     `json:"nextCursor,omitempty"`
	ErrorCode  string     `json:"errorCode,omitempty"`
	ErrorMsg   string     `json:"errorMsg,omitempty"`
	Retryable  bool       `json:"retryable,omitempty"`
	LatencyMs  int64      `json:"latencyMs"`
	Cached     bool       `json:"cached,omitempty"`
}

// SearchSession aggregates federated search results across sources.
type SearchSession struct {
	ID          string                        `json:"id"`
	Query       SearchQuery                   `json:"query"`
	Status      string                        `json:"status"` // running, completed, cancelled
	CreatedAt   time.Time                     `json:"createdAt"`
	CompletedAt *time.Time                    `json:"completedAt,omitempty"`
	Sources     map[string]SourceSearchStatus `json:"sources"`
}

// PreviewResult contains bounded plain-text preview content for a resource.
type PreviewResult struct {
	ResourceID   string       `json:"resourceId"`
	FormatID     string       `json:"formatId"`
	Title        string       `json:"title"`
	Encoding     string       `json:"encoding"`
	NeedsConfirm bool         `json:"needsConfirm,omitempty"`
	Truncated    bool         `json:"truncated"`
	RightsStatus RightsStatus `json:"rightsStatus"`
	License      string       `json:"license,omitempty"`
	DetailURL    string       `json:"detailUrl,omitempty"`
	Text         string       `json:"text"`
}

// DownloadPlan is generated strictly server-side by Provider.Resolve.
type DownloadPlan struct {
	Kind         string            `json:"kind"` // http, local-file, inline-text
	URL          string            `json:"url,omitempty"`
	LocalPath    string            `json:"localPath,omitempty"`
	InlineText   string            `json:"inlineText,omitempty"`
	Headers      map[string]string `json:"headers,omitempty"`
	AllowedHosts []string          `json:"allowedHosts,omitempty"`
	Filename     string            `json:"filename"`
	MIME         string            `json:"mime"`
	Encoding     string            `json:"encoding,omitempty"`
	ExpectedSize int64             `json:"expectedSize,omitempty"`
	ExpectedSHA  string            `json:"expectedSha,omitempty"`
	MaxBytes     int64             `json:"maxBytes,omitempty"`
}

// DownloadState represents the lifecycle of a download task.
type DownloadState string

const (
	StateQueued      DownloadState = "Queued"
	StateResolving   DownloadState = "Resolving"
	StateDownloading DownloadState = "Downloading"
	StateVerifying   DownloadState = "Verifying"
	StateProcessing  DownloadState = "Processing"
	StateCompleted   DownloadState = "Completed"
	StatePaused      DownloadState = "Paused"
	StateFailed      DownloadState = "Failed"
	StateCancelled   DownloadState = "Cancelled"
)

// IsTerminal reports whether no further state transitions are permitted.
func (s DownloadState) IsTerminal() bool {
	return s == StateCompleted || s == StateCancelled
}

// DownloadOptions configures post-download processing.
type DownloadOptions struct {
	ExportUTF8       bool   `json:"exportUtf8"`
	KeepOriginal     bool   `json:"keepOriginal"`
	PreferredCharset string `json:"preferredCharset,omitempty"`
	ConvertTo        string `json:"convertTo,omitempty"`     // "", "txt"
	ScriptConvert    string `json:"scriptConvert,omitempty"` // "", "s2t", "t2s", "s2tw", "tw2s", "s2hk", "hk2s"
}

// DownloadTask represents a persisted download job.
type DownloadTask struct {
	ID              string          `json:"id"`
	Version         int64           `json:"version"`
	IdempotencyKey  string          `json:"idempotencyKey,omitempty"`
	ResourceID      string          `json:"resourceId"`
	SourceID        string          `json:"sourceId"`
	ExternalID      string          `json:"externalId"`
	FormatID        string          `json:"formatId"`
	Title           string          `json:"title"`
	Authors         []string        `json:"authors,omitempty"`
	Edition         string          `json:"edition,omitempty"`
	License         string          `json:"license,omitempty"`
	DetailURL       string          `json:"detailUrl,omitempty"`
	Options         DownloadOptions `json:"options"`
	State           DownloadState   `json:"state"`
	BytesDownloaded int64           `json:"bytesDownloaded"`
	TotalBytes      int64           `json:"totalBytes"`
	ETag            string          `json:"etag,omitempty"`
	LastModified    string          `json:"lastModified,omitempty"`
	Retries         int             `json:"retries"`
	ErrorCode       string          `json:"errorCode,omitempty"`
	ErrorMessage    string          `json:"errorMessage,omitempty"`
	Retryable       bool            `json:"retryable,omitempty"`
	OriginalFileID  string          `json:"originalFileId,omitempty"`
	ExportFileID    string          `json:"exportFileId,omitempty"`
	NeedsConfirm    bool            `json:"needsConfirm,omitempty"`
	CreatedAt       time.Time       `json:"createdAt"`
	UpdatedAt       time.Time       `json:"updatedAt"`
}

// StoredFile represents a registered local artifact (original or exported).
type StoredFile struct {
	ID             string    `json:"id"`
	TaskID         string    `json:"taskId,omitempty"`
	ResourceID     string    `json:"resourceId,omitempty"`
	SourceID       string    `json:"sourceId,omitempty"`
	Title          string    `json:"title"`
	Authors        []string  `json:"authors,omitempty"`
	Edition        string    `json:"edition,omitempty"`
	License        string    `json:"license,omitempty"`
	DetailURL      string    `json:"detailUrl,omitempty"`
	Kind           string    `json:"kind"` // original, export, merged
	Filename       string    `json:"filename"`
	RelativePath   string    `json:"relativePath"`
	MIME           string    `json:"mime"`
	Encoding       string    `json:"encoding,omitempty"`
	Size           int64     `json:"size"`
	SHA256         string    `json:"sha256"`
	DuplicateOfID  string    `json:"duplicateOfId,omitempty"`
	CreatedAt      time.Time `json:"createdAt"`
}

// FavoriteItem stores a user-bookmarked resource.
type FavoriteItem struct {
	ID         string    `json:"id"`
	ResourceID string    `json:"resourceId"`
	SourceID   string    `json:"sourceId"`
	Title      string    `json:"title"`
	Authors    []string  `json:"authors,omitempty"`
	Type       string    `json:"type"`
	Edition    string    `json:"edition,omitempty"`
	DetailURL  string    `json:"detailUrl,omitempty"`
	CreatedAt  time.Time `json:"createdAt"`
}

// SearchHistoryEntry records past queries.
type SearchHistoryEntry struct {
	ID        string    `json:"id"`
	Keyword   string    `json:"keyword"`
	Type      string    `json:"type,omitempty"`
	SourceIDs []string  `json:"sourceIds,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// WebDAVSettings configures optional WebDAV export (disabled by default, credential refs only).
type WebDAVSettings struct {
	Endpoint     string   `json:"endpoint,omitempty"`
	BasePath     string   `json:"basePath,omitempty"`
	AllowedHosts []string `json:"allowedHosts,omitempty"`
	UsernameRef  string   `json:"usernameRef,omitempty"`
	PasswordRef  string   `json:"passwordRef,omitempty"`
}

// S3Settings configures optional S3-compatible object export (disabled by default, credential refs only).
type S3Settings struct {
	Endpoint     string   `json:"endpoint,omitempty"`
	Region       string   `json:"region,omitempty"`
	Bucket       string   `json:"bucket,omitempty"`
	Prefix       string   `json:"prefix,omitempty"`
	AllowedHosts []string `json:"allowedHosts,omitempty"`
	AccessKeyRef string   `json:"accessKeyRef,omitempty"`
	SecretKeyRef string   `json:"secretKeyRef,omitempty"`
	PathStyle    bool     `json:"pathStyle,omitempty"`
}

// RemoteExportSettings guards optional P2 WebDAV/S3 remote export.
type RemoteExportSettings struct {
	Enabled bool           `json:"enabled"`
	WebDAV  WebDAVSettings `json:"webdav,omitempty"`
	S3      S3Settings     `json:"s3,omitempty"`
}

// Aria2Settings guards optional P2 aria2 JSON-RPC engine integration (disabled by default).
type Aria2Settings struct {
	Enabled       bool     `json:"enabled"`
	RPCEndpoint   string   `json:"rpcEndpoint,omitempty"`
	SecretRef     string   `json:"secretRef,omitempty"`
	AllowedHosts  []string `json:"allowedHosts,omitempty"`
	AllowLoopback bool     `json:"allowLoopback,omitempty"`
}

// IntegrationSettings guards optional P3 integrations (unauthorized external writes remain off).
type IntegrationSettings struct {
	MCPEnabled            bool `json:"mcpEnabled"`
	MCPAllowWrite         bool `json:"mcpAllowWrite"`
	SafeExportEnabled     bool `json:"safeExportEnabled"`
	ExternalWritesEnabled bool `json:"externalWritesEnabled"`
}

// AppSettings holds runtime user-configurable limits and defaults.
type AppSettings struct {
	PreferFormat         string               `json:"preferFormat"` // default "txt"
	DefaultExportUTF8    bool                 `json:"defaultExportUtf8"`
	KeepOriginal         bool                 `json:"keepOriginal"`
	DefaultScriptConvert string               `json:"defaultScriptConvert,omitempty"`
	MaxConcurrentGlobal  int                  `json:"maxConcurrentGlobal"`
	MaxConcurrentPerHost int                  `json:"maxConcurrentPerHost"`
	MaxStorageBytes      int64                `json:"maxStorageBytes"`
	MinFreeDiskBytes     int64                `json:"minFreeDiskBytes"`
	DefaultTimeoutSec    int                  `json:"defaultTimeoutSec"`
	RemoteExport         RemoteExportSettings `json:"remoteExport,omitempty"`
	Aria2                Aria2Settings        `json:"aria2,omitempty"`
	Integrations         IntegrationSettings  `json:"integrations,omitempty"`
}

// DefaultAppSettings returns safe baseline settings.
func DefaultAppSettings() AppSettings {
	return AppSettings{
		PreferFormat:         "txt",
		DefaultExportUTF8:    true,
		KeepOriginal:         true,
		DefaultScriptConvert: "",
		MaxConcurrentGlobal:  4,
		MaxConcurrentPerHost: 2,
		MaxStorageBytes:      2 * 1024 * 1024 * 1024, // 2 GiB
		MinFreeDiskBytes:     100 * 1024 * 1024,      // 100 MiB
		DefaultTimeoutSec:    12,
		RemoteExport:         RemoteExportSettings{Enabled: false},
		Aria2:                Aria2Settings{Enabled: false},
		Integrations: IntegrationSettings{
			MCPEnabled:            false,
			MCPAllowWrite:         false,
			SafeExportEnabled:     true,
			ExternalWritesEnabled: false,
		},
	}
}
