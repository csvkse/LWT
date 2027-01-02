package auth

import (
	"slices"
	"time"
)

// Capability 常量定义（对齐设计文档 4.3 / 4.5 节）。
const (
	CapVaultRead          = "vault:read"
	CapVaultManage        = "vault:manage"
	CapNoteRead           = "note:read"
	CapNoteSearch         = "note:search"
	CapNoteWrite          = "note:write"
	CapNoteDelete         = "note:delete"
	CapNotePurge          = "note:purge"
	CapNoteForceOverwrite = "note:force_overwrite"
	CapGraphRead          = "graph:read"
	CapBatchExec          = "batch:exec"
	CapMcpInvoke          = "mcp:invoke"
	CapBindingManage      = "binding:manage"
)

// 通道常量。
const (
	ChannelREST = "rest"
	ChannelMCP  = "mcp"
)

// 4 套内置快捷预设名称。
const (
	PresetReadonlyAssistant = "readonly_assistant"
	PresetEditorAgent       = "editor_agent"
	PresetVaultMaintainer   = "vault_maintainer"
	PresetAdmin             = "admin"
)

var allCapabilities = []string{
	CapVaultRead,
	CapVaultManage,
	CapNoteRead,
	CapNoteSearch,
	CapNoteWrite,
	CapNoteDelete,
	CapNotePurge,
	CapNoteForceOverwrite,
	CapGraphRead,
	CapBatchExec,
	CapMcpInvoke,
	CapBindingManage,
}

var presetCapabilities = map[string][]string{
	PresetReadonlyAssistant: {
		CapVaultRead,
		CapNoteRead,
		CapNoteSearch,
		CapGraphRead,
		CapMcpInvoke,
	},
	PresetEditorAgent: {
		CapVaultRead,
		CapNoteRead,
		CapNoteSearch,
		CapGraphRead,
		CapMcpInvoke,
		CapNoteWrite,
		CapBatchExec,
	},
	PresetVaultMaintainer: {
		CapVaultRead,
		CapNoteRead,
		CapNoteSearch,
		CapGraphRead,
		CapMcpInvoke,
		CapNoteWrite,
		CapBatchExec,
		CapNoteDelete,
	},
	PresetAdmin: {
		CapVaultRead,
		CapVaultManage,
		CapNoteRead,
		CapNoteSearch,
		CapNoteWrite,
		CapNoteDelete,
		CapNotePurge,
		CapNoteForceOverwrite,
		CapGraphRead,
		CapBatchExec,
		CapMcpInvoke,
		CapBindingManage,
	},
}

// AllCapabilities 返回系统定义的全部 Capability 副本。
func AllCapabilities() []string {
	out := make([]string, len(allCapabilities))
	copy(out, allCapabilities)
	return out
}

// IsValidCapability 判断能力名是否合法。
func IsValidCapability(cap string) bool {
	return slices.Contains(allCapabilities, cap)
}

// IsWriteCapability 判断指定 Capability 是否属于写/删/变更类能力。
func IsWriteCapability(cap string) bool {
	switch cap {
	case CapNoteWrite, CapNoteDelete, CapNotePurge, CapNoteForceOverwrite, CapVaultManage, CapBindingManage:
		return true
	default:
		return false
	}
}

// PresetCapabilities 返回指定预设的 Capability 列表副本。
func PresetCapabilities(preset string) ([]string, bool) {
	caps, ok := presetCapabilities[preset]
	if !ok {
		return nil, false
	}
	out := make([]string, len(caps))
	copy(out, caps)
	return out, true
}

// Presets 返回全部 4 套内置预设及其能力映射副本。
func Presets() map[string][]string {
	out := make(map[string][]string, len(presetCapabilities))
	for k, v := range presetCapabilities {
		cp := make([]string, len(v))
		copy(cp, v)
		out[k] = cp
	}
	return out
}

// VaultScope 描述单 Vault 维度的目录前缀边界与只读覆写策略。
type VaultScope struct {
	VaultID          string   `json:"vaultId"`
	AllowedPrefixes  []string `json:"allowedPrefixes,omitempty"`
	DeniedPrefixes   []string `json:"deniedPrefixes,omitempty"`
	ReadOnlyOverride bool     `json:"readOnlyOverride,omitempty"`
}

// RateLimitConfig 描述单 Token 的分钟级限流与单次请求负载上限。
type RateLimitConfig struct {
	RequestsPerMinute int   `json:"requestsPerMinute"`
	WritesPerMinute   int   `json:"writesPerMinute"`
	MaxPayloadBytes   int64 `json:"maxPayloadBytes,omitempty"`
}

// ApiKeyRecord 描述持久化在 {stateDir}/api_keys.json 中的外部 API/MCP 密钥记录。
type ApiKeyRecord struct {
	ID             string          `json:"id"`
	Name           string          `json:"name"`
	KeyPrefix      string          `json:"keyPrefix"`
	KeyHash        string          `json:"keyHash,omitempty"`
	IsEnabled      bool            `json:"isEnabled"`
	Preset         string          `json:"preset,omitempty"`
	Channels       []string        `json:"channels"`
	Capabilities   []string        `json:"capabilities"`
	AllowAllVaults bool            `json:"allowAllVaults"`
	VaultScopes    []VaultScope    `json:"vaultScopes,omitempty"`
	AllowedTools   []string        `json:"allowedTools,omitempty"`
	RateLimit      RateLimitConfig `json:"rateLimit"`
	IPAllowlist    []string        `json:"ipAllowlist,omitempty"`
	CreatedAt      time.Time       `json:"createdAt"`
	UpdatedAt      time.Time       `json:"updatedAt,omitempty"`
	ExpiresAt      *time.Time      `json:"expiresAt,omitempty"`
	LastUsedAt     *time.Time      `json:"lastUsedAt,omitempty"`
}

// Redacted 返回移除 KeyHash 的深拷贝（供列表、详情及外部响应返回，防哈希泄漏）。
func (r ApiKeyRecord) Redacted() ApiKeyRecord {
	cp := r
	cp.KeyHash = ""
	if r.Channels != nil {
		cp.Channels = append([]string(nil), r.Channels...)
	}
	if r.Capabilities != nil {
		cp.Capabilities = append([]string(nil), r.Capabilities...)
	}
	if r.AllowedTools != nil {
		cp.AllowedTools = append([]string(nil), r.AllowedTools...)
	}
	if r.IPAllowlist != nil {
		cp.IPAllowlist = append([]string(nil), r.IPAllowlist...)
	}
	if r.VaultScopes != nil {
		cp.VaultScopes = make([]VaultScope, len(r.VaultScopes))
		for i, sc := range r.VaultScopes {
			cp.VaultScopes[i] = VaultScope{
				VaultID:          sc.VaultID,
				AllowedPrefixes:  append([]string(nil), sc.AllowedPrefixes...),
				DeniedPrefixes:   append([]string(nil), sc.DeniedPrefixes...),
				ReadOnlyOverride: sc.ReadOnlyOverride,
			}
		}
	}
	if r.ExpiresAt != nil {
		t := *r.ExpiresAt
		cp.ExpiresAt = &t
	}
	if r.LastUsedAt != nil {
		t := *r.LastUsedAt
		cp.LastUsedAt = &t
	}
	return cp
}

// CreateKeyRequest 创建 API Key 入参。
type CreateKeyRequest struct {
	Name           string          `json:"name"`
	Preset         string          `json:"preset,omitempty"`
	Channels       []string        `json:"channels,omitempty"`
	Capabilities   []string        `json:"capabilities,omitempty"`
	AllowAllVaults bool            `json:"allowAllVaults,omitempty"`
	VaultScopes    []VaultScope    `json:"vaultScopes,omitempty"`
	AllowedTools   []string        `json:"allowedTools,omitempty"`
	RateLimit      RateLimitConfig `json:"rateLimit,omitempty"`
	IPAllowlist    []string        `json:"ipAllowlist,omitempty"`
	ExpiresAt      *time.Time      `json:"expiresAt,omitempty"`
	IsEnabled      *bool           `json:"isEnabled,omitempty"`
}

// UpdateKeyRequest 更新 API Key 入参。
type UpdateKeyRequest struct {
	Name           *string          `json:"name,omitempty"`
	Preset         *string          `json:"preset,omitempty"`
	Channels       []string         `json:"channels,omitempty"`
	Capabilities   []string         `json:"capabilities,omitempty"`
	AllowAllVaults *bool            `json:"allowAllVaults,omitempty"`
	VaultScopes    []VaultScope     `json:"vaultScopes,omitempty"`
	AllowedTools   []string         `json:"allowedTools,omitempty"`
	RateLimit      *RateLimitConfig `json:"rateLimit,omitempty"`
	IPAllowlist    []string         `json:"ipAllowlist,omitempty"`
	ExpiresAt      *time.Time       `json:"expiresAt,omitempty"`
	ClearExpiresAt bool             `json:"clearExpiresAt,omitempty"`
	IsEnabled      *bool            `json:"isEnabled,omitempty"`
}
