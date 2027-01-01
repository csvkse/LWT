package model

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
)

var (
	CategoryRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	DateRe     = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	IDRe       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)
)

func ValidateCategory(cat string) error {
	if !CategoryRe.MatchString(cat) {
		return fmt.Errorf("invalid category %q: must match %s", cat, CategoryRe.String())
	}
	return nil
}

func ValidateDate(date string) error {
	if !DateRe.MatchString(date) {
		return fmt.Errorf("invalid date %q: must match YYYY-MM-DD", date)
	}
	if _, err := time.Parse("2006-01-02", date); err != nil {
		return fmt.Errorf("invalid calendar date %q: %w", date, err)
	}
	return nil
}

func ValidateID(id string) error {
	if !IDRe.MatchString(id) {
		return fmt.Errorf("invalid id %q: must match %s", id, IDRe.String())
	}
	return nil
}

func ComputeItemID(sourceID, canonicalUID string) string {
	sum := sha256.Sum256([]byte(sourceID + ":" + canonicalUID))
	return hex.EncodeToString(sum[:])[:24]
}

// ItemMetrics preserves nil for missing metrics rather than coercing to 0.
type ItemMetrics struct {
	Upvotes   *int64 `json:"upvotes,omitempty"`
	Comments  *int64 `json:"comments,omitempty"`
	Stars     *int64 `json:"stars,omitempty"`
	Citations *int64 `json:"citations,omitempty"`
}

type DedupInfo struct {
	CanonicalKey  string `json:"canonical_key"`
	ContentSHA256 string `json:"content_sha256"`
	SimHash64     uint64 `json:"simhash64"`
	ClusterID     string `json:"cluster_id"`
	DuplicateOf   string `json:"duplicate_of,omitempty"`
	Revision      int    `json:"revision"`
}

// SignalItem is the normalized Schema v1 record persisted in items.jsonl and SQLite.
type SignalItem struct {
	ItemID             string         `json:"item_id"`
	SourceID           string         `json:"source_id"`
	SourceFamily       string         `json:"source_family"`
	Category           string         `json:"category"`
	Kind               string         `json:"kind"`
	CanonicalURL       string         `json:"canonical_url"`
	ExternalUID        string         `json:"external_uid"`
	Title              string         `json:"title"`
	Summary            string         `json:"summary"`
	BodyRef            string         `json:"body_ref,omitempty"`
	BodyText           string         `json:"-"` // Full markdown body before archiving
	BodyTruncated      bool           `json:"body_truncated,omitempty"`
	ContentDegraded    bool           `json:"content_degraded,omitempty"`
	DegradeReason      string         `json:"degrade_reason,omitempty"`
	Authors            []string       `json:"authors,omitempty"`
	Domain             string         `json:"domain"`
	Lang               string         `json:"lang"`
	PublishedAt        time.Time      `json:"published_at"`
	PublishedEstimated bool           `json:"published_estimated,omitempty"`
	FetchedAt          time.Time      `json:"fetched_at"`
	Metrics            ItemMetrics    `json:"metrics"`
	Dedup              DedupInfo      `json:"dedup"`
	Metadata           map[string]any `json:"metadata,omitempty"`
	EntrySHA256        string         `json:"entry_sha256,omitempty"`
}

// BucketTime returns the deterministic UTC time used for archive bucketing.
func (s *SignalItem) BucketTime() time.Time {
	if !s.PublishedAt.IsZero() {
		return s.PublishedAt.UTC()
	}
	if !s.FetchedAt.IsZero() {
		return s.FetchedAt.UTC()
	}
	return time.Now().UTC()
}

type PolitenessConfig struct {
	MinIntervalSec   int  `json:"minIntervalSec,omitempty"`
	RespectRobotsTxt bool `json:"respectRobotsTxt,omitempty"`
	TimeoutSec       int  `json:"timeoutSec,omitempty"`
	LookbackSec      int  `json:"lookbackSec,omitempty"`
}

type NetworkConfig struct {
	ProxyMode       string `json:"proxyMode,omitempty"`       // "direct" | "socks5_plugin"
	ProxyAddr       string `json:"proxyAddr,omitempty"`       // optional override, default 127.0.0.1:18080
	ProxyAuthEnvRef string `json:"proxyAuthEnvRef,omitempty"` // optional env var name "user:pass"
	ProxyDNSResolve bool   `json:"proxyDnsResolve,omitempty"` // allowed ONLY for official domain whitelist
}

type SourceConfig struct {
	NotifyRevisions bool `json:"notifyRevisions,omitempty"`
	ID           string           `json:"id"`
	Name         string           `json:"name"`
	Enabled      bool             `json:"enabled"`
	Category     string           `json:"category"`
	SourceFamily string           `json:"sourceFamily"`
	FamilyWeight float64          `json:"familyWeight,omitempty"` // [0.5, 1.5], default 1.0
	AdapterType  string           `json:"adapterType"`            // web_rss|web_html|http_api|paper_arxiv|external_http|external_exec
	ContentMode  string           `json:"contentMode,omitempty"`  // metadata_only|full_text|rendered_full_text
	Schedule     string           `json:"schedule,omitempty"`     // cron or interval like "*/30 * * * *" or "30m"
	Politeness   PolitenessConfig `json:"politeness,omitempty"`
	Network      NetworkConfig    `json:"network,omitempty"`
	Config       json.RawMessage  `json:"config"`
	CreatedAt    time.Time        `json:"createdAt,omitempty"`
	UpdatedAt    time.Time        `json:"updatedAt,omitempty"`
}

func (s *SourceConfig) NormalizeDefaults() {
	if s.ContentMode == "" {
		s.ContentMode = "metadata_only"
	}
	if s.Network.ProxyMode == "" {
		s.Network.ProxyMode = "direct"
	}
	if s.FamilyWeight < 0.5 || s.FamilyWeight > 1.5 {
		s.FamilyWeight = 1.0
	}
	if s.Politeness.MinIntervalSec <= 0 {
		if s.AdapterType == "paper_arxiv" {
			s.Politeness.MinIntervalSec = 5
		} else {
			s.Politeness.MinIntervalSec = 2
		}
	}
	if s.Politeness.TimeoutSec <= 0 {
		s.Politeness.TimeoutSec = 15
	}
	if s.Politeness.LookbackSec <= 0 {
		s.Politeness.LookbackSec = 600
	}
	if s.SourceFamily == "" {
		s.SourceFamily = s.AdapterType
	}
}

func (s *SourceConfig) Validate() error {
	if err := ValidateID(s.ID); err != nil {
		return err
	}
	if strings.TrimSpace(s.Name) == "" {
		return fmt.Errorf("source name is required")
	}
	if err := ValidateCategory(s.Category); err != nil {
		return err
	}
	switch s.AdapterType {
	case "web_rss", "web_html", "http_api", "paper_arxiv", "external_http", "external_exec":
	default:
		return fmt.Errorf("unsupported adapterType %q", s.AdapterType)
	}
	switch s.ContentMode {
	case "", "metadata_only", "full_text", "rendered_full_text":
	default:
		return fmt.Errorf("unsupported contentMode %q", s.ContentMode)
	}
	switch s.Network.ProxyMode {
	case "", "direct", "socks5_plugin":
	default:
		return fmt.Errorf("unsupported proxyMode %q", s.Network.ProxyMode)
	}
	return nil
}

type SourceStatusView struct {
	SourceConfig
	HealthState   string    `json:"healthState"`
	FailCount     int       `json:"failCount"`
	OkCount       int       `json:"okCount"`
	LastMessage   string    `json:"lastMessage,omitempty"`
	LastLatencyMs int64     `json:"lastLatencyMs,omitempty"`
	NextRetryAt   time.Time `json:"nextRetryAt,omitempty"`
	LastFetchAt   time.Time `json:"lastFetchAt,omitempty"`
}

type TopicConfig struct {
	ID              string    `json:"id"`
	Name            string    `json:"name"`
	Enabled         bool      `json:"enabled"`
	Categories      []string  `json:"categories,omitempty"`
	Keywords        []string  `json:"keywords"`
	SourceFamilies  []string  `json:"sourceFamilies,omitempty"` // Subscribed families for Rt denominator
	HighMark        float64   `json:"highMark,omitempty"`       // Default 3.0
	LowMark         float64   `json:"lowMark,omitempty"`        // Default 2.2
	ConfirmWindows  int       `json:"confirmWindows,omitempty"` // Default 2
	MinClusters     int       `json:"minClusters,omitempty"`    // Default 3
	MinCoverage     float64   `json:"minCoverage,omitempty"`    // Default 0.70
	AlertCooldownHr int       `json:"alertCooldownHr,omitempty"`// Default 6
	CreatedAt       time.Time `json:"createdAt,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt,omitempty"`
}

func (t *TopicConfig) NormalizeDefaults() {
	if t.HighMark <= 0 {
		t.HighMark = 3.0
	}
	if t.LowMark <= 0 {
		t.LowMark = 2.2
	}
	if t.ConfirmWindows <= 0 {
		t.ConfirmWindows = 2
	}
	if t.MinClusters <= 0 {
		t.MinClusters = 3
	}
	if t.MinCoverage <= 0 {
		t.MinCoverage = 0.70
	}
	if t.AlertCooldownHr <= 0 {
		t.AlertCooldownHr = 6
	}
}

func (t *TopicConfig) Validate() error {
	if err := ValidateID(t.ID); err != nil {
		return err
	}
	if strings.TrimSpace(t.Name) == "" {
		return fmt.Errorf("topic name is required")
	}
	if len(t.Keywords) == 0 {
		return fmt.Errorf("topic keywords cannot be empty")
	}
	for _, cat := range t.Categories {
		if err := ValidateCategory(cat); err != nil {
			return err
		}
	}
	return nil
}

type Checkpoint struct {
	SourceID      string         `json:"source_id"`
	Cursor        string         `json:"cursor,omitempty"`
	ETag          string         `json:"etag,omitempty"`
	LastModified  string         `json:"last_modified,omitempty"`
	WatermarkUnix int64          `json:"watermark_unix,omitempty"`
	LastRunID     string         `json:"last_run_id,omitempty"`
	Extra         map[string]any `json:"extra,omitempty"`
	UpdatedAt     time.Time      `json:"updated_at,omitempty"`
}

type RunRecord struct {
	RunID         string         `json:"runId"`
	RequestID     string         `json:"requestId,omitempty"`
	Kind          string         `json:"kind"` // "fetch" | "reindex"
	SourceID      string         `json:"sourceId,omitempty"`
	State         string         `json:"state"` // "queued" | "running" | "succeeded" | "failed" | "interrupted"
	Accepted      bool           `json:"accepted"`
	StartedAt     time.Time      `json:"startedAt,omitempty"`
	FinishedAt    time.Time      `json:"finishedAt,omitempty"`
	FetchedCount  int            `json:"fetchedCount"`
	NewCount      int            `json:"newCount"`
	DedupL1Count  int            `json:"dedupL1Count"`
	DedupL2Count  int            `json:"dedupL2Count"`
	DedupL3Count  int            `json:"dedupL3Count"`
	ErrorCount    int            `json:"errorCount"`
	Message       string         `json:"message,omitempty"`
	Details       map[string]any `json:"details,omitempty"`
}

type TrendMetrics struct {
	TopicID           string         `json:"topicId"`
	TopicName         string         `json:"topicName"`
	Window            string         `json:"window"`
	ComputedAt        time.Time      `json:"computedAt"`
	Timezone          string         `json:"timezone"`
	RawCount          int            `json:"rawCount"`
	ClusterCount      int            `json:"clusterCount"`
	SampleClusters    int            `json:"sampleClusters"`
	EffectiveVolume   float64        `json:"effectiveVolume"`
	BaselineMedian    float64        `json:"baselineMedian"`
	BaselineMAD       float64        `json:"baselineMAD"`
	BurstScore        float64        `json:"burstScore"`
	Resonance         float64        `json:"resonance"`
	FamiliesHit       int            `json:"familiesHit"`
	FamiliesTotal     int            `json:"familiesTotal"`
	Momentum          float64        `json:"momentum"`
	SentimentRaw      float64        `json:"sentimentRaw"`
	SentimentShrunk   float64        `json:"sentimentShrunk"`
	SentimentMethod   string         `json:"sentimentMethod"`
	EvidenceQuotes    []string       `json:"evidenceQuotes,omitempty"`
	CoverageRatio     float64        `json:"coverageRatio"`
	PartialCoverage   bool           `json:"partialCoverage"`
	Confidence        string         `json:"confidence"` // "low" | "medium" | "high"
	FSMState          string         `json:"fsmState"`   // "Normal" | "Candidate" | "Alerting"
	LangBreakdown     map[string]int `json:"langBreakdown,omitempty"`
	SuppressDropAlert bool           `json:"suppressDropAlert,omitempty"`
}

type StatsSnapshot struct {
	TotalItems       int64     `json:"totalItems"`
	TotalClusters    int64     `json:"totalClusters"`
	DedupRatio       float64   `json:"dedupRatio"`
	SourcesTotal     int       `json:"sourcesTotal"`
	SourcesEnabled   int       `json:"sourcesEnabled"`
	SourcesHealthy   int       `json:"sourcesHealthy"`
	CoverageRatio    float64   `json:"coverageRatio"`
	ArchiveBytes     int64     `json:"archiveBytes"`
	ArchiveFiles     int64     `json:"archiveFiles"`
	DailyWriteBytes  int64     `json:"dailyWriteBytes"`
	DailyWriteCap    int64     `json:"dailyWriteCap"`
	DiskScannedAt    time.Time `json:"diskScannedAt,omitempty"`
	DiskCacheStale   bool      `json:"diskCacheStale,omitempty"`
	LastFetchAt      time.Time `json:"lastFetchAt,omitempty"`
}
