package model

import "time"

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

func IsValidSeverity(s string) bool {
	return s == SeverityInfo || s == SeverityWarn || s == SeverityError || s == SeverityCritical
}

type Notification struct {
	ID             string         `json:"id"`
	DedupeKey      string         `json:"dedupeKey,omitempty"`
	Source         string         `json:"source"`
	OriginDeviceID string         `json:"originDeviceId,omitempty"`
	Title          string         `json:"title"`
	Summary        string         `json:"summary,omitempty"`
	Body           string         `json:"body"`
	Severity       string         `json:"severity"`
	Tags           []string       `json:"tags,omitempty"`
	Metadata       map[string]any `json:"metadata,omitempty"`
	IsEncrypted    bool           `json:"isEncrypted,omitempty"`
	E2eeScheme     string         `json:"e2eeScheme,omitempty"`
	E2eeFormat     string         `json:"e2eeFormat,omitempty"`
	E2eeKid        string         `json:"e2eeKid,omitempty"`
	IsRead         bool           `json:"isRead"`
	IsArchived     bool           `json:"isArchived"`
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
	Tags           []string           `json:"tags,omitempty"`
	Channels       []string           `json:"channels,omitempty"`
	DedupeKey      string             `json:"dedupeKey,omitempty"`
	Source         string             `json:"source,omitempty"`
	OriginDeviceID string             `json:"originDeviceId,omitempty"`
	Metadata       map[string]any     `json:"metadata,omitempty"`
	SaveToInbox    *bool              `json:"saveToInbox,omitempty"`
	E2ee           *NotifyE2eeOptions `json:"e2ee,omitempty"`
}

type NotifyResponse struct {
	OK               bool              `json:"ok"`
	NotificationID   string            `json:"notificationId"`
	Deduplicated     bool              `json:"deduplicated"`
	QueuedDeliveries int               `json:"queuedDeliveries"`
	SkippedReasons   map[string]string `json:"skippedReasons,omitempty"`
	Deliveries       []Delivery        `json:"deliveries,omitempty"`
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
