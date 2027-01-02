package auth

import (
	"net"
	"path"
	"slices"
	"strings"
	"time"

	"lwt/obsidian-vault/internal/security"
)

// AuthRequest 表示一次待鉴权的业务访问上下文。
type AuthRequest struct {
	Channel    string // "rest" | "mcp"
	ClientIP   string // 客户端 IP（支持 ip 或 ip:port）
	Capability string // 所需业务能力，如 "note:write"
	VaultID    string // 目标 Vault ID（如为库级/笔记级操作则必填）
	Path       string // 目标 Vault 内部相对路径（如涉及笔记或目录）
	ToolName   string // MCP 工具名（仅 MCP tools/call 场景可选传入）
	IsWrite    bool   // 是否写操作（也可由 Capability 自动推断）
}

// AuthDecision 表示 Fail-Closed 鉴权裁决结果。
type AuthDecision struct {
	Allowed        bool
	Code           string
	Reason         string
	NormalizedPath string
}

// Authorizer 实现 Fail-Closed + Deny-Overrides 细粒度权限裁决引擎。
type Authorizer struct {
	now func() time.Time
}

func NewAuthorizer() *Authorizer {
	return &Authorizer{
		now: func() time.Time { return time.Now().UTC() },
	}
}

// Authorize 按严格 Fail-Closed 顺序执行全链路裁决：
// 1. 启用状态 -> 2. 过期时间 -> 3. IP CIDR 白名单 -> 4. 通道 -> 5. Capability (含 MCP 门禁)
// -> 6. AllowedTools -> 7. Vault 归属与 readOnlyOverride -> 8. 路径规范化/防穿越 -> 9. 系统强制拒绝路径
// -> 10. 前缀黑名单 (Deny-Overrides) -> 11. 前缀白名单。
func (a *Authorizer) Authorize(rec *ApiKeyRecord, req AuthRequest) AuthDecision {
	if rec == nil || !rec.IsEnabled {
		return deny("token_disabled", "api key is disabled or missing")
	}

	now := a.now()
	if rec.ExpiresAt != nil && !now.Before(*rec.ExpiresAt) {
		return deny("token_expired", "api key has expired")
	}

	// IP CIDR 白名单校验（配置非空时 Fail-Closed）
	if len(rec.IPAllowlist) > 0 {
		if !matchIPAllowlist(req.ClientIP, rec.IPAllowlist) {
			return deny("ip_denied", "client IP is not in allowlist")
		}
	}

	// 通道校验
	ch := strings.ToLower(strings.TrimSpace(req.Channel))
	if ch == "" || !slices.Contains(rec.Channels, ch) {
		return deny("channel_denied", "channel not permitted for this api key")
	}
	if ch == ChannelMCP && !slices.Contains(rec.Capabilities, CapMcpInvoke) {
		return deny("capability_denied", "missing mcp:invoke capability")
	}

	// Capability 校验
	capName := strings.TrimSpace(req.Capability)
	if capName == "" || !slices.Contains(rec.Capabilities, capName) {
		return deny("capability_denied", "missing required capability: "+capName)
	}

	// MCP 工具白名单校验
	if req.ToolName != "" && !matchAllowedTool(req.ToolName, rec.AllowedTools) {
		return deny("tool_denied", "mcp tool not permitted: "+req.ToolName)
	}

	// 若未指定 VaultID 但指定了 Path，Fail-Closed 拒绝
	if req.VaultID == "" {
		if req.Path != "" {
			return deny("vault_denied", "vaultId is required when path is specified")
		}
		return AuthDecision{Allowed: true, Code: "allow"}
	}

	// Vault 归属校验
	scope := findVaultScope(rec.VaultScopes, req.VaultID)
	if scope == nil && !rec.AllowAllVaults {
		return deny("vault_denied", "vault is outside token scope")
	}

	// 单库只读覆写（即使 Token 拥有写能力，也不得写入 readOnlyOverride=true 的库）
	isWrite := req.IsWrite || IsWriteCapability(capName)
	if scope != nil && scope.ReadOnlyOverride && isWrite {
		return deny("readonly_override", "vault is restricted to read-only for this token")
	}

	// 路径级边界校验
	if req.Path == "" {
		return AuthDecision{Allowed: true, Code: "allow"}
	}

	normPath, err := NormalizeAndValidatePath(req.Path)
	if err != nil {
		return deny("path_invalid", "invalid or traversal path rejected")
	}

	// 系统强制隐式拒绝（.obsidian/、.git/、.lwt-binding.json）
	if security.IsProtectedSystemPath(normPath) {
		return deny("system_path_denied", "access to protected system path is forbidden")
	}

	if scope != nil {
		// Deny-Overrides：黑名单恒优先于白名单
		for _, dp := range scope.DeniedPrefixes {
			if matchPathPrefix(normPath, dp) {
				return deny("prefix_denied", "path matches denied prefix")
			}
		}
		// 白名单非空时必须命中至少一条
		if len(scope.AllowedPrefixes) > 0 {
			allowed := false
			for _, ap := range scope.AllowedPrefixes {
				if matchPathPrefix(normPath, ap) {
					allowed = true
					break
				}
			}
			if !allowed {
				return deny("prefix_not_allowed", "path is outside allowed prefixes")
			}
		}
	}

	return AuthDecision{
		Allowed:        true,
		Code:           "allow",
		NormalizedPath: normPath,
	}
}

// CanAccessVault 快速判断 Token 是否有权访问指定 Vault（用于列表与侧信道过滤）。
func (a *Authorizer) CanAccessVault(rec *ApiKeyRecord, vaultID string) bool {
	if rec == nil || !rec.IsEnabled || vaultID == "" {
		return false
	}
	if rec.AllowAllVaults {
		return true
	}
	return findVaultScope(rec.VaultScopes, vaultID) != nil
}

// FilterPath 快速判断单条相对路径是否处于 Token 对指定 Vault 的可见范围内（用于 tree/search/graph 过滤）。
func (a *Authorizer) FilterPath(rec *ApiKeyRecord, vaultID, relPath string) bool {
	if !a.CanAccessVault(rec, vaultID) {
		return false
	}
	norm, err := NormalizeAndValidatePath(relPath)
	if err != nil || security.IsProtectedSystemPath(norm) {
		return false
	}
	scope := findVaultScope(rec.VaultScopes, vaultID)
	if scope == nil {
		return rec.AllowAllVaults
	}
	for _, dp := range scope.DeniedPrefixes {
		if matchPathPrefix(norm, dp) {
			return false
		}
	}
	if len(scope.AllowedPrefixes) > 0 {
		for _, ap := range scope.AllowedPrefixes {
			if matchPathPrefix(norm, ap) {
				return true
			}
		}
		return false
	}
	return true
}

// CanInvokeTool 判断 Token 在 tools/list 裁剪阶段是否可见指定 MCP 工具。
// 综合考量：mcp:invoke、所需 Capability、AllowedTools 白名单，以及若全部授权 Vault 均为 readOnlyOverride 则自动剔除写/删工具。
func (a *Authorizer) CanInvokeTool(rec *ApiKeyRecord, toolName, requiredCap string) bool {
	if rec == nil || !rec.IsEnabled {
		return false
	}
	if rec.ExpiresAt != nil && !a.now().Before(*rec.ExpiresAt) {
		return false
	}
	if !slices.Contains(rec.Channels, ChannelMCP) || !slices.Contains(rec.Capabilities, CapMcpInvoke) {
		return false
	}
	if requiredCap != "" && !slices.Contains(rec.Capabilities, requiredCap) {
		return false
	}
	if !matchAllowedTool(toolName, rec.AllowedTools) {
		return false
	}
	if IsWriteCapability(requiredCap) && a.AllVaultsReadOnly(rec) {
		return false
	}
	return true
}

// AllVaultsReadOnly 判断 Token 授权范围内的全部 Vault 是否均被 readOnlyOverride 锁定（或无任何可写 Vault）。
func (a *Authorizer) AllVaultsReadOnly(rec *ApiKeyRecord) bool {
	if rec == nil {
		return true
	}
	if rec.AllowAllVaults {
		return false
	}
	if len(rec.VaultScopes) == 0 {
		return true
	}
	for _, sc := range rec.VaultScopes {
		if !sc.ReadOnlyOverride {
			return false
		}
	}
	return true
}

// VaultEffectivePrefixes 返回 Token 对指定 Vault 的有效前缀配置及只读覆写标记。
func (a *Authorizer) VaultEffectivePrefixes(rec *ApiKeyRecord, vaultID string) (allowed []string, denied []string, readOnlyOverride bool) {
	if rec == nil {
		return nil, nil, false
	}
	sc := findVaultScope(rec.VaultScopes, vaultID)
	if sc == nil {
		return nil, nil, false
	}
	return append([]string(nil), sc.AllowedPrefixes...), append([]string(nil), sc.DeniedPrefixes...), sc.ReadOnlyOverride
}

// NormalizeAndValidatePath 规范化相对路径并拦截 %2e%2e / %252e%252e / %2f / %5c / \x00 等穿越载荷。
func NormalizeAndValidatePath(raw string) (string, error) {
	return security.NormalizeRelPath(raw)
}

func deny(code, reason string) AuthDecision {
	return AuthDecision{
		Allowed: false,
		Code:    code,
		Reason:  reason,
	}
}

func findVaultScope(scopes []VaultScope, vaultID string) *VaultScope {
	for i := range scopes {
		if scopes[i].VaultID == vaultID {
			return &scopes[i]
		}
	}
	return nil
}

func matchPathPrefix(normPath, rawPrefix string) bool {
	p := strings.TrimSpace(strings.ReplaceAll(rawPrefix, "\\", "/"))
	if p == "" || p == "*" || p == "/" {
		return true
	}
	p = strings.TrimPrefix(p, "/")
	p = strings.TrimSuffix(p, "/")
	p = path.Clean(p)
	if p == "." || p == "" {
		return true
	}
	if normPath == p {
		return true
	}
	return strings.HasPrefix(normPath, p+"/")
}

func matchAllowedTool(toolName string, patterns []string) bool {
	if len(patterns) == 0 {
		return false
	}
	for _, pat := range patterns {
		pat = strings.TrimSpace(pat)
		if pat == "" {
			continue
		}
		if pat == "*" || pat == toolName {
			return true
		}
		if strings.HasSuffix(pat, "*") && strings.HasPrefix(toolName, strings.TrimSuffix(pat, "*")) {
			return true
		}
	}
	return false
}

func matchIPAllowlist(rawIP string, allowlist []string) bool {
	ipStr := strings.TrimSpace(rawIP)
	if ipStr == "" {
		return false
	}
	if host, _, err := net.SplitHostPort(ipStr); err == nil {
		ipStr = host
	}
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}
	for _, entry := range allowlist {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if strings.Contains(entry, "/") {
			if _, ipNet, err := net.ParseCIDR(entry); err == nil && ipNet.Contains(ip) {
				return true
			}
			continue
		}
		if allowedIP := net.ParseIP(entry); allowedIP != nil && allowedIP.Equal(ip) {
			return true
		}
	}
	return false
}
