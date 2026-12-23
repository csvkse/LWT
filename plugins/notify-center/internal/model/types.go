package model

import (
	"fmt"
	"strings"
	"time"
)

const (
	NotificationTypeSystem   = "system"
	NotificationTypeAlert    = "alert"
	NotificationTypeTask     = "task"
	NotificationTypeSecurity = "security"
	NotificationTypeTest     = "test"
	NotificationTypeGeneral  = "general"

	DefaultTagGroup = "default"

	MaxTypeLen       = 32
	MaxTagGroupLen   = 24
	MaxTagLabelLen   = 32
	MaxTagLen        = 64
	MaxInboxTagCount = 16
)

const (
	SeverityInfo     = "info"
	SeverityWarn     = "warn"
	SeverityError    = "error"
	SeverityCritical = "critical"
)

const (
	DeliveryPending     = "pending"
	DeliveryDispatching = "dispatching"
	DeliveryDelivered   = "delivered"
	DeliveryRetrying    = "retrying"
	DeliveryDeadLetter  = "dead_letter"
	DeliverySkipped     = "skipped"
)

const (
	ChannelWebhook  = "webhook"
	ChannelPushPlus = "pushplus"
	ChannelBark     = "bark"
	ChannelNtfy     = "ntfy"
	ChannelGotify   = "gotify"
	ChannelWeCom    = "wecom"
	ChannelDingTalk = "dingtalk"
	ChannelFeishu   = "feishu"
	ChannelMQTT     = "mqtt"
	ChannelSSE      = "sse"
	ChannelWS       = "ws"
	ChannelHTTPPoll = "http-poll"
)

const (
	DirectionOutbound = "outbound"
	DirectionInbound  = "inbound"
	DirectionBoth     = "both"
)

func IsValidDirection(d string) bool {
	return d == DirectionOutbound || d == DirectionInbound || d == DirectionBoth
}

func SupportsOutbound(chType string) bool {
	switch chType {
	case ChannelHTTPPoll:
		return false
	default:
		return true
	}
}

func SupportsInbound(chType string) bool {
	switch chType {
	case ChannelWebhook, ChannelMQTT, ChannelSSE, ChannelWS, ChannelHTTPPoll:
		return true
	default:
		return false
	}
}

func DefaultDirection(chType string) string {
	switch chType {
	case ChannelSSE, ChannelHTTPPoll:
		return DirectionInbound
	case ChannelMQTT, ChannelWS:
		return DirectionBoth
	default:
		return DirectionOutbound
	}
}

func EffectiveDirection(c ChannelConfig) string {
	if IsValidDirection(c.Direction) {
		return c.Direction
	}
	return DefaultDirection(c.Type)
}

func (c ChannelConfig) CanOutbound() bool {
	d := EffectiveDirection(c)
	return (d == DirectionOutbound || d == DirectionBoth) && SupportsOutbound(c.Type)
}

func (c ChannelConfig) CanInbound() bool {
	d := EffectiveDirection(c)
	return (d == DirectionInbound || d == DirectionBoth) && SupportsInbound(c.Type)
}

func SeverityRank(s string) int {
	switch s {
	case SeverityCritical:
		return 4
	case SeverityError:
		return 3
	case SeverityWarn:
		return 2
	case SeverityInfo, "":
		return 1
	default:
		return 0
	}
}

// TypeDisplayName 返回消息类型的展示名称，未知扩展类型原样返回。
func TypeDisplayName(t string) string {
	switch t {
	case NotificationTypeSystem:
		return "系统"
	case NotificationTypeAlert:
		return "告警"
	case NotificationTypeTask:
		return "任务"
	case NotificationTypeSecurity:
		return "安全"
	case NotificationTypeTest:
		return "测试"
	case NotificationTypeGeneral, "":
		return "默认 / 通用"
	default:
		return t
	}
}

func isValidTypeChar(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '.' || r == ':' || r == '-'
}

func isValidTypeValue(t string) bool {
	if len(t) == 0 || len(t) > MaxTypeLen {
		return false
	}
	for _, r := range t {
		if !isValidTypeChar(r) {
			return false
		}
	}
	return true
}

// NormalizeType 规范化消息类型：trim + 小写；空值回退 general 且无 warning；
// 非法字符或超长回退 general 并返回可选 warning。
func NormalizeType(raw string) (string, string) {
	t := strings.ToLower(strings.TrimSpace(raw))
	if t == "" {
		return NotificationTypeGeneral, ""
	}
	if !isValidTypeValue(t) {
		return NotificationTypeGeneral, fmt.Sprintf("invalid type %q: fallback to %q", raw, NotificationTypeGeneral)
	}
	return t, ""
}

// EffectiveType 读时推断有效类型（不写回）：显式合法 Type 优先；历史空值按 severity/source/title 推断。
func EffectiveType(n Notification) string {
	raw := strings.TrimSpace(n.Type)
	if raw != "" {
		if t, warn := NormalizeType(raw); warn == "" {
			return t
		}
	}
	sev := strings.ToLower(strings.TrimSpace(n.Severity))
	if sev == SeverityError || sev == SeverityCritical {
		return NotificationTypeAlert
	}
	src := strings.ToLower(strings.TrimSpace(n.Source))
	if strings.HasPrefix(src, "mcp") || strings.HasPrefix(src, "workflow") {
		return NotificationTypeTask
	}
	if strings.HasPrefix(src, "test") || strings.Contains(n.Title, "测试") {
		return NotificationTypeTest
	}
	return NotificationTypeGeneral
}

func isValidTagSegment(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
			r == '_' || r == '.' || r == ':' || r == '-') {
			return false
		}
	}
	return true
}

// ParseTag 解析两级标签。无 "/" 时归入 DefaultTagGroup；单斜杠格式为 group/label；
// 禁止多斜杠、首尾斜杠，限制 Group<=24、Label<=32、总长<=64。
func ParseTag(raw string) (group, label string, ok bool) {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > MaxTagLen {
		return "", "", false
	}
	slashCount := strings.Count(s, "/")
	if slashCount == 0 {
		if len(s) > MaxTagLabelLen || !isValidTagSegment(s) {
			return "", "", false
		}
		return DefaultTagGroup, s, true
	}
	if slashCount != 1 {
		return "", "", false
	}
	parts := strings.SplitN(s, "/", 2)
	g, l := parts[0], parts[1]
	if g == "" || l == "" {
		return "", "", false
	}
	if len(g) > MaxTagGroupLen || len(l) > MaxTagLabelLen {
		return "", "", false
	}
	if !isValidTagSegment(g) || !isValidTagSegment(l) {
		return "", "", false
	}
	return g, l, true
}

// NormalizeTags 归一化标签列表：trim、去空、大小写不敏感去重并保留首次展示大小写、
// 非法/超限项丢弃并返回 warnings，最多保留 16 个。
func NormalizeTags(raw []string) ([]string, []string) {
	out := make([]string, 0, len(raw))
	warnings := make([]string, 0)
	seen := make(map[string]struct{}, len(raw))
	for _, r := range raw {
		s := strings.TrimSpace(r)
		if s == "" {
			continue
		}
		if _, _, ok := ParseTag(s); !ok {
			warnings = append(warnings, fmt.Sprintf("invalid tag %q: dropped", r))
			continue
		}
		key := strings.ToLower(s)
		if _, dup := seen[key]; dup {
			continue
		}
		if len(out) >= MaxInboxTagCount {
			warnings = append(warnings, fmt.Sprintf("tag %q dropped: exceeds max %d tags", r, MaxInboxTagCount))
			continue
		}
		seen[key] = struct{}{}
		out = append(out, s)
	}
	return out, warnings
}

// MatchTagRule 判断标签是否命中规则：支持精确匹配（大小写不敏感）、group/* 整组匹配、
// default/* 匹配无 "/" 或 default/*，以及 default/x 与 x 互通。
func MatchTagRule(rule, tag string) bool {
	r := strings.TrimSpace(rule)
	if r == "" {
		return false
	}
	if r == "*" {
		return true
	}
	if strings.HasSuffix(r, "/*") {
		g := strings.TrimSpace(strings.TrimSuffix(r, "/*"))
		if g == "" {
			return false
		}
		tg, _, ok := ParseTag(tag)
		if !ok {
			return false
		}
		return strings.EqualFold(tg, g)
	}
	rg, rl, rok := ParseTag(r)
	tg, tl, tok := ParseTag(tag)
	if rok && tok {
		return strings.EqualFold(rg, tg) && strings.EqualFold(rl, tl)
	}
	return strings.EqualFold(r, strings.TrimSpace(tag))
}

// InboxFilter 收件箱统一过滤条件，列表与统计共用同一谓词。
type InboxFilter struct {
	Cursor          string
	Limit           int
	UnreadOnly      bool
	IncludeArchived bool
	ArchivedOnly    bool
	Severity        string
	Tag             string
	Keyword         string
	Since           time.Time
	Type            string
	Types           []string
	TagGroup        string
	Tags            []string
	TagMode         string
	ExcludeTags     []string
}

type InboxTypeStat struct {
	Type        string `json:"type"`
	DisplayName string `json:"displayName"`
	Count       int    `json:"count"`
}

type InboxSeverityStat struct {
	Severity string `json:"severity"`
	Count    int    `json:"count"`
}

type InboxTopTagStat struct {
	Tag   string `json:"tag"`
	Group string `json:"group"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

type InboxTagGroupChild struct {
	Tag   string `json:"tag"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

type InboxTagGroupStat struct {
	Key         string               `json:"key"`
	DisplayName string               `json:"displayName"`
	Count       int                  `json:"count"`
	Children    []InboxTagGroupChild `json:"children"`
}

type InboxStats struct {
	DefaultGroupKey string              `json:"defaultGroupKey"`
	Total           int                 `json:"total"`
	Unread          int                 `json:"unread"`
	Archived        int                 `json:"archived"`
	UntaggedCount   int                 `json:"untaggedCount"`
	ByType          []InboxTypeStat     `json:"byType"`
	BySeverity      []InboxSeverityStat `json:"bySeverity"`
	TopTags         []InboxTopTagStat   `json:"topTags"`
	TagGroups       []InboxTagGroupStat `json:"tagGroups"`
	ComputedAtUTC   time.Time           `json:"computedAtUtc"`
}

func IsValidSeverity(s string) bool {
	return s == SeverityInfo || s == SeverityWarn || s == SeverityError || s == SeverityCritical
}

type Notification struct {
	ID                 string         `json:"id"`
	DedupeKey          string         `json:"dedupeKey,omitempty"`
	Source             string         `json:"source"`
	OriginDeviceID     string         `json:"originDeviceId,omitempty"`
	Title              string         `json:"title"`
	Summary            string         `json:"summary,omitempty"`
	Body               string         `json:"body"`
	Severity           string         `json:"severity"`
	Type               string         `json:"type,omitempty"`
	Tags               []string       `json:"tags,omitempty"`
	Metadata           map[string]any `json:"metadata,omitempty"`
	IsEncrypted        bool           `json:"isEncrypted,omitempty"`
	E2eeScheme         string         `json:"e2eeScheme,omitempty"`
	E2eeFormat         string         `json:"e2eeFormat,omitempty"`
	E2eeKid            string         `json:"e2eeKid,omitempty"`
	IsRead             bool           `json:"isRead"`
	IsArchived         bool           `json:"isArchived"`
	CreatedAtUTC       time.Time      `json:"createdAtUtc"`
	SourceCreatedAtUTC *time.Time     `json:"sourceCreatedAtUtc,omitempty"`
	AckedAtUTC         *time.Time     `json:"ackedAtUtc,omitempty"`
}

type E2eeScheme struct {
	ID             string `json:"id"`
	Standard       string `json:"standard"`
	DisplayName    string `json:"displayName"`
	Alg            string `json:"alg"`
	Enc            string `json:"enc"`
	Asymmetric     bool   `json:"asymmetric"`
	ReadOnlyLegacy bool   `json:"readOnlyLegacy,omitempty"`
}

type E2eeDevice struct {
	ID           string     `json:"id"`
	DeviceName   string     `json:"deviceName"`
	KeyID        string     `json:"keyId"`
	Algorithm    string     `json:"algorithm"`
	PublicKeyJwk string     `json:"publicKeyJwk"`
	CreatedAtUTC time.Time  `json:"createdAtUtc"`
	LastSeenUTC  *time.Time `json:"lastSeenAtUtc,omitempty"`
	IsActive     bool       `json:"isActive"`
}

type RegisterE2eeDeviceRequest struct {
	DeviceName   string `json:"deviceName"`
	PublicKeyJwk string `json:"publicKeyJwk"`
	Algorithm    string `json:"algorithm,omitempty"`
	KeyID        string `json:"keyId,omitempty"`
}

type RealtimeEvent struct {
	Type           string        `json:"type"` // notification | state_changed
	Notification   *Notification `json:"notification,omitempty"`
	IDs            []string      `json:"ids,omitempty"`
	Action         string        `json:"action,omitempty"` // read | unread | archive | unarchive | delete | read_all
	OriginConnID   string        `json:"-"`
	OriginDeviceID string        `json:"originDeviceId,omitempty"`
	TimestampUTC   time.Time     `json:"timestampUtc"`
}

// ChannelConfig 保存非敏感配置与环境变量引用名；绝不在 API 响应中回显明文凭据。
type ChannelConfig struct {
	ID              string            `json:"id"`
	Type            string            `json:"type"`
	Direction       string            `json:"direction,omitempty"` // outbound | inbound | both
	Name            string            `json:"name"`
	Enabled         bool              `json:"enabled"`
	Tags            []string          `json:"tags,omitempty"`
	MinSeverity     string            `json:"minSeverity,omitempty"`
	AllowPrivateNet bool              `json:"allowPrivateNet,omitempty"`
	Settings        map[string]string `json:"settings,omitempty"`
	// EnvSecretKeys: 逻辑键名 -> 宿主注入的环境变量名（如 {"token": "PUSHPLUS_TOKEN"}）
	EnvSecretKeys map[string]string `json:"envSecretKeys,omitempty"`
	// InlineSecrets 只存在于磁盘（0600）与内存，API 响应恒清空并改用 HasInlineSecrets 暴露
	InlineSecrets    map[string]string `json:"inlineSecrets,omitempty"`
	HasInlineSecrets map[string]bool   `json:"hasInlineSecrets,omitempty"`
	RateLimitPerMin  int               `json:"rateLimitPerMin,omitempty"`
	MaxAttempts      int               `json:"maxAttempts,omitempty"`
	UpdatedAtUTC     time.Time         `json:"updatedAtUtc"`
}

func (c ChannelConfig) Redacted() ChannelConfig {
	out := c
	if len(c.InlineSecrets) > 0 {
		flags := make(map[string]bool, len(c.InlineSecrets))
		for k, v := range c.InlineSecrets {
			flags[k] = v != ""
		}
		out.HasInlineSecrets = flags
	}
	out.InlineSecrets = nil
	return out
}

type ChannelUpsertRequest struct {
	ID               string            `json:"id"`
	Type             string            `json:"type"`
	Direction        string            `json:"direction,omitempty"` // outbound | inbound | both
	Name             string            `json:"name"`
	Enabled          *bool             `json:"enabled,omitempty"`
	Tags             []string          `json:"tags,omitempty"`
	MinSeverity      string            `json:"minSeverity,omitempty"`
	AllowPrivateNet  bool              `json:"allowPrivateNet,omitempty"`
	Settings         map[string]string `json:"settings,omitempty"`
	EnvSecretKeys    map[string]string `json:"envSecretKeys,omitempty"`
	InlineSecrets    map[string]string `json:"inlineSecrets,omitempty"`
	KeepInlineSecret bool              `json:"keepInlineSecret,omitempty"`
	RateLimitPerMin  int               `json:"rateLimitPerMin,omitempty"`
	MaxAttempts      int               `json:"maxAttempts,omitempty"`
}

type Delivery struct {
	ID              string    `json:"id"`
	NotificationID  string    `json:"notificationId"`
	ChannelID       string    `json:"channelId"`
	ChannelType     string    `json:"channelType"`
	Status          string    `json:"status"`
	Attempt         int       `json:"attempt"`
	MaxAttempts     int       `json:"maxAttempts"`
	NextRetryAtUTC  time.Time `json:"nextRetryAtUtc,omitempty"`
	LastErrorMasked string    `json:"lastErrorMasked,omitempty"`
	LastHTTPStatus  int       `json:"lastHttpStatus,omitempty"`
	UpdatedAtUTC    time.Time `json:"updatedAtUtc"`
}

// NotifyE2eeOptions 描述单次发送请求的端对端加密三态覆盖：
// nil / Enabled==nil：继承目标渠道默认配置；
// Enabled==true：强制开启加密（jwe-ecdh-p256 等在入口统一加密一次，防明文落库）；
// Enabled==false：请求跳过渠道默认加密（除非渠道配置了 settings.e2eeForce="true"）。
type NotifyE2eeOptions struct {
	Enabled    *bool    `json:"enabled,omitempty"`
	Scheme     string   `json:"scheme,omitempty"`     // jwe-ecdh-p256 | jwe-pbes2 | jwe-a256kw
	Scope      string   `json:"scope,omitempty"`      // body | both
	Recipients []string `json:"recipients,omitempty"` // 可选设备 kid/id 列表（留空包裹全部活跃公钥）
	Key        string   `json:"key,omitempty"`        // 可选对称方案临时密钥（仅内存使用，绝不落盘）
}

type NotifyRequest struct {
	Title          string             `json:"title"`
	Summary        string             `json:"summary,omitempty"`
	Body           string             `json:"body"`
	Severity       string             `json:"severity,omitempty"`
	Type           string             `json:"type,omitempty"`
	Tags           []string           `json:"tags,omitempty"`
	Channels       []string           `json:"channels,omitempty"`
	DedupeKey      string             `json:"dedupeKey,omitempty"`
	Source         string             `json:"source,omitempty"`
	OriginDeviceID string             `json:"originDeviceId,omitempty"`
	Metadata       map[string]any     `json:"metadata,omitempty"`
	SaveToInbox    *bool              `json:"saveToInbox,omitempty"`
	RouteByTags    *bool              `json:"routeByTags,omitempty"` // nil 视为 true
	E2ee           *NotifyE2eeOptions `json:"e2ee,omitempty"`
}

type NotifyResponse struct {
	OK               bool              `json:"ok"`
	NotificationID   string            `json:"notificationId"`
	Deduplicated     bool              `json:"deduplicated"`
	QueuedDeliveries int               `json:"queuedDeliveries"`
	SkippedReasons   map[string]string `json:"skippedReasons,omitempty"`
	Deliveries       []Delivery        `json:"deliveries,omitempty"`
	Warnings         []string          `json:"warnings,omitempty"`
}

type InboxResponse struct {
	Items       []Notification `json:"items"`
	NextCursor  string         `json:"nextCursor,omitempty"`
	UnreadCount int            `json:"unreadCount"`
}

type InboxAckRequest struct {
	IDs    []string `json:"ids"`
	Action string   `json:"action"` // read | unread | archive
}
