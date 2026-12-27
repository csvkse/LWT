package policy

import (
	"encoding/json"
	"strings"
)

// ToolDescriptor is the frozen tool contract shared with the frontend.
type ToolDescriptor struct {
	Name        string         `json:"name"`
	Title       string         `json:"title,omitempty"`
	Description string         `json:"description"`
	Risk        Risk           `json:"risk"`
	Source      string         `json:"source"`
	Idempotent  bool           `json:"idempotent"`
	Capability  string         `json:"capability,omitempty"`
	InputSchema map[string]any `json:"inputSchema"`
}

// Catalog is an immutable lookup of statically risk-classified tools.
type Catalog struct {
	tools map[string]ToolDescriptor
	order []string
}

func obj(required []string, props map[string]any) map[string]any {
	if props == nil {
		props = map[string]any{}
	}
	out := map[string]any{
		"type":                 "object",
		"properties":           props,
		"additionalProperties": false,
	}
	if len(required) > 0 {
		out["required"] = required
	}
	return out
}

func str(max int, pattern string) map[string]any {
	m := map[string]any{"type": "string"}
	if max > 0 {
		m["maxLength"] = max
	}
	if pattern != "" {
		m["pattern"] = pattern
	}
	return m
}

func integer(min, max int) map[string]any {
	return map[string]any{"type": "integer", "minimum": min, "maximum": max}
}

const refPattern = `^el_[a-f0-9]{8,32}$`
const routePattern = `^(#/[A-Za-z0-9/_-]*|/app/#/[A-Za-z0-9/_-]*)$`

// NewCatalog builds the frozen static catalog.
func NewCatalog() *Catalog {
	tools := []ToolDescriptor{
		// R0 read-only
		{Name: "ui.get_route", Title: "读取当前路由", Description: "返回当前页面路由、标题与查询参数。", Risk: RiskR0, Source: "ui", Idempotent: true, InputSchema: obj(nil, nil)},
		{Name: "ui.snapshot", Title: "获取页面可交互快照", Description: "默认返回精简树（仅可交互元素、标题/卡片与引用 ref，不含密码值）；按钮自动附带所属卡片 context，可用 keyword 匹配卡片内按钮、rootRef 扫描指定卡片内部、offset/limit 分页，detail=full 才返回完整节点。", Risk: RiskR0, Source: "ui", Idempotent: true, InputSchema: obj(nil, map[string]any{"maxNodes": integer(1, 300), "selector": str(200, ""), "rootRef": str(40, `^el_[a-f0-9]{8,32}$`), "keyword": str(200, ""), "offset": integer(0, 100000), "limit": integer(1, 300), "detail": str(8, "^(compact|full)$"), "interactiveOnly": map[string]any{"type": "boolean"}})},
		{Name: "ui.wait_for", Title: "等待元素出现", Description: "等待选择器对应元素出现，只读。", Risk: RiskR0, Source: "ui", Idempotent: true, InputSchema: obj([]string{"selector"}, map[string]any{"selector": str(200, ""), "timeoutMs": integer(100, 10000)})},
		{Name: "api.get", Title: "调用后端只读 API", Description: "只读查询。operation 与 path 二选一，优先使用 operation，系统状态用 system.status。", Risk: RiskR0, Source: "backend", Idempotent: true, InputSchema: obj(nil, map[string]any{"path": str(300, `^/api/[A-Za-z0-9/_?&=.,%-]*$`), "operation": map[string]any{"type": "string", "enum": readOperations}})},
		{Name: "mcp.list_tools", Title: "列出 MCP 工具", Description: "列出平台内置 MCP 工具清单。", Risk: RiskR0, Source: "mcp", Idempotent: true, InputSchema: obj(nil, nil)},

		// R1 low-risk reversible UI
		{Name: "ui.navigate", Title: "站内导航", Description: "切换到站内已知路由，禁止外部 URL。", Risk: RiskR1, Source: "ui", Idempotent: true, InputSchema: obj([]string{"route"}, map[string]any{"route": str(160, routePattern)})},
		{Name: "ui.click", Title: "点击元素", Description: "点击最新快照返回的 ref 对应元素。", Risk: RiskR1, Source: "ui", Idempotent: false, InputSchema: obj([]string{"ref"}, map[string]any{"ref": str(40, refPattern), "reason": str(200, "")})},
		{Name: "ui.fill", Title: "填写表单草稿", Description: "向 ref 对应输入框写入非敏感草稿值。", Risk: RiskR1, Source: "ui", Idempotent: true, InputSchema: obj([]string{"ref", "value"}, map[string]any{"ref": str(40, refPattern), "value": str(4000, "")})},
		{Name: "ui.select", Title: "选择下拉项", Description: "选择 ref 对应下拉框选项。", Risk: RiskR1, Source: "ui", Idempotent: true, InputSchema: obj([]string{"ref", "option"}, map[string]any{"ref": str(40, refPattern), "option": str(200, "")})},
		{Name: "ui.scroll", Title: "滚动区域", Description: "滚动 ref 或当前视口。", Risk: RiskR1, Source: "ui", Idempotent: true, InputSchema: obj(nil, map[string]any{"ref": str(40, refPattern), "delta": integer(-5000, 5000)})},

		// R2 business writes (single approval in read_write)
		{Name: "api.create", Title: "创建后端资源", Description: "创建业务资源（POST），或触发系统清理扫描/预览计划（/plugins/system-cleaner/api/scans|plans）。", Risk: RiskR2, Source: "backend", Idempotent: false, InputSchema: obj([]string{"path", "body"}, map[string]any{"path": str(300, `^(/api/[A-Za-z0-9/_-]+|/plugins/system-cleaner/api/(scans|plans))$`), "body": map[string]any{"type": "object"}})},
		{Name: "api.update", Title: "更新后端资源", Description: "更新业务资源（PUT）。", Risk: RiskR2, Source: "backend", Idempotent: true, InputSchema: obj([]string{"path", "body"}, map[string]any{"path": str(300, `^/api/[A-Za-z0-9/_-]+$`), "body": map[string]any{"type": "object"}})},
		{Name: "plugin_control", Title: "控制插件进程", Description: "启动或重启插件（stop 会自动升级为 R3）。", Risk: RiskR2, Source: "mcp", Idempotent: false, InputSchema: obj([]string{"pluginId", "action"}, map[string]any{"pluginId": str(128, `^[a-zA-Z0-9._-]+$`), "action": map[string]any{"type": "string", "enum": []any{"start", "restart", "stop"}}})},
		{Name: "schedule_create", Title: "创建定时任务", Description: "创建定时任务。", Risk: RiskR2, Source: "mcp", Idempotent: false, InputSchema: obj([]string{"name", "cron"}, map[string]any{"name": str(120, ""), "cron": str(80, ""), "command": str(500, "")})},
		{Name: "workflow_run", Title: "运行工作流", Description: "触发既有工作流。", Risk: RiskR2, Source: "mcp", Idempotent: false, InputSchema: obj([]string{"workflowId"}, map[string]any{"workflowId": str(128, `^[a-zA-Z0-9._-]+$`)})},
		{Name: "command_create", Title: "创建命令", Description: "保存常用命令（不执行）。", Risk: RiskR2, Source: "mcp", Idempotent: false, InputSchema: obj([]string{"name", "command"}, map[string]any{"name": str(120, ""), "command": str(500, "")})},
		{Name: "mcp.call_tool", Title: "调用 MCP 工具", Description: "按静态规则映射目标 MCP 工具风险等级。", Risk: RiskR3, Source: "mcp", Idempotent: false, InputSchema: obj([]string{"tool"}, map[string]any{"tool": str(128, `^[a-zA-Z0-9._-]+$`), "arguments": map[string]any{"type": "object"}})},

		// R3 high-risk (requires allowR3 + strong confirmation)

		// R4 forbidden in every mode; recognized internally, never exposed to the model.
		{Name: "auth.change_credential", Title: "修改登录凭据", Description: "修改管理员凭据（禁止自动化）。", Risk: RiskR4, Source: "backend", Idempotent: false, InputSchema: obj(nil, nil)},
		{Name: "api_keys.create", Title: "创建 API Key", Description: "创建 API Key（禁止自动化）。", Risk: RiskR4, Source: "backend", Idempotent: false, InputSchema: obj(nil, nil)},
		{Name: "security_policies.update", Title: "修改安全策略", Description: "修改安全策略（禁止自动化）。", Risk: RiskR4, Source: "backend", Idempotent: false, InputSchema: obj(nil, nil)},
		{Name: "plugins.storage_write", Title: "写插件存储", Description: "原始插件存储写入（禁止自动化）。", Risk: RiskR4, Source: "mcp", Idempotent: false, InputSchema: obj(nil, nil)},
		{Name: "plugins.code_write", Title: "写插件源码", Description: "原始插件源码写入（禁止自动化）。", Risk: RiskR4, Source: "mcp", Idempotent: false, InputSchema: obj(nil, nil)},
		{Name: "frp_config_write", Title: "修改 FRP 配置", Description: "修改 FRP 隧道配置（禁止自动化）。", Risk: RiskR4, Source: "backend", Idempotent: false, InputSchema: obj(nil, nil)},
		{Name: "easytier_write", Title: "修改 EasyTier", Description: "修改 EasyTier 配置（禁止自动化）。", Risk: RiskR4, Source: "backend", Idempotent: false, InputSchema: obj(nil, nil)},
	}
	c := &Catalog{tools: make(map[string]ToolDescriptor, len(tools))}
	for _, t := range tools {
		c.tools[t.Name] = t
		c.order = append(c.order, t.Name)
	}
	return c
}

// Lookup returns a descriptor by exact tool name.
func (c *Catalog) Lookup(name string) (ToolDescriptor, bool) {
	if c == nil {
		return ToolDescriptor{}, false
	}
	d, ok := c.tools[name]
	return d, ok
}

// All returns all descriptors in stable order.
func (c *Catalog) All() []ToolDescriptor {
	out := make([]ToolDescriptor, 0, len(c.order))
	for _, n := range c.order {
		out = append(out, c.tools[n])
	}
	return out
}

// ModelTools returns descriptors safe to expose to the LLM (R0-R3 only).
func (c *Catalog) ModelTools() []ToolDescriptor {
	out := make([]ToolDescriptor, 0, len(c.order))
	for _, n := range c.order {
		d := c.tools[n]
		if d.Risk != RiskR4 {
			out = append(out, d)
		}
	}
	return out
}

// ClassifyMCPName maps an upstream MCP tool name to a deterministic risk tier.
func ClassifyMCPName(name string) Risk {
	n := strings.ToLower(name)
	if n == "" {
		return RiskR3
	}
	for _, bad := range []string{"credential", "password", "api_key", "apikey", "security_policy", "securitypolicies", "secrets", "frp_config", "easytier"} {
		if strings.Contains(n, bad) {
			return RiskR4
		}
	}
	for _, high := range []string{"delete", "remove", "stop", "execute", "exec", "edit", "prune", "debug", "terminal_", "command_run", "systemd_action", "docker_action", "restart", "batch_run", "quickexecute", "quick_execute", "restore", "unmount", "purge", "destroy", "write"} {
		if strings.Contains(n, high) {
			return RiskR3
		}
	}
	for _, mid := range []string{"create", "update", "start", "run", "invoke", "apply", "set_", "rename", "mkdir", "upload", "enable", "disable"} {
		if strings.Contains(n, mid) {
			return RiskR2
		}
	}
	for _, low := range []string{"list", "get", "status", "read", "validate", "info", "describe", "search", "health"} {
		if strings.Contains(n, low) {
			return RiskR0
		}
	}
	return RiskR3
}

// EffectiveRisk applies deterministic per-argument escalation on top of the static tier.
func EffectiveRisk(desc ToolDescriptor, args any) (Risk, string) {
	risk := desc.Risk
	m, _ := args.(map[string]any)
	if desc.Name == "plugin_control" {
		if action, _ := m["action"].(string); action == "stop" {
			return RiskR3, "plugin stop escalates to R3"
		}
	}
	if desc.Name == "mcp.call_tool" {
		target, _ := m["tool"].(string)
		return ClassifyMCPName(target), "mcp tool risk mapping"
	}
	if desc.Name == "api.get" || desc.Name == "api.create" || desc.Name == "api.update" {
		if p, _ := m["path"].(string); isProtectedAPIPath(p) {
			return RiskR4, "credential/security API is forbidden"
		}
	}
	return risk, ""
}

func riskRank(r Risk) int {
	switch r {
	case RiskR0:
		return 0
	case RiskR1:
		return 1
	case RiskR2:
		return 2
	case RiskR3:
		return 3
	case RiskR4:
		return 4
	default:
		return 4
	}
}

func isProtectedAPIPath(p string) bool {
	low := strings.ToLower(p)
	for _, bad := range []string{"/api/auth/", "/api/apikeys", "/api/securitypolicies", "/api/frptunnel/config", "/api/easytier", "/api/services/config", "/api/plugins/import", "/api/plugins/repo", "/api/plugins/systemmode"} {
		if strings.Contains(low, bad) {
			return true
		}
	}
	if strings.HasPrefix(low, "/api/plugins/") && (strings.Contains(low, "/storage") || strings.Contains(low, "/code") || strings.Contains(low, "/files")) {
		return true
	}
	return false
}

// ToolGroup maps a descriptor source to its configurable group name.
func ToolGroup(d ToolDescriptor) string {
	switch d.Source {
	case "ui":
		return "ui"
	case "backend":
		return "api"
	case "mcp":
		return "mcp"
	default:
		return d.Source
	}
}

// GroupDisabled reports whether a descriptor belongs to a disabled group.
func GroupDisabled(d ToolDescriptor, groups []string) bool {
	g := ToolGroup(d)
	for _, item := range groups {
		if strings.EqualFold(strings.TrimSpace(item), g) {
			return true
		}
	}
	return false
}

// ToolDefsJSON converts exposed descriptors into OpenAI tool definitions.
func (c *Catalog) ToolDefsJSON() []map[string]any {
	return c.ToolDefsFiltered(nil)
}

// ToolDefsFiltered converts exposed descriptors into tool definitions while
// omitting descriptors whose group is disabled.
func (c *Catalog) ToolDefsFiltered(disabledGroups []string) []map[string]any {
	defs := make([]map[string]any, 0)
	for _, d := range c.ModelTools() {
		if GroupDisabled(d, disabledGroups) {
			continue
		}
		defs = append(defs, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        d.Name,
				"description": d.Description + " (risk " + string(d.Risk) + ")",
				"parameters":  d.InputSchema,
			},
		})
	}
	return defs
}

// DynamicTool is a frontend-discovered MCP tool descriptor. It is untrusted
// metadata: callers must clamp lengths and never let it change any risk tier.
type DynamicTool struct {
	Name        string `json:"name"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	Risk        Risk   `json:"risk"`
}

// DynamicMCPPrefix separates dynamically discovered MCP tool aliases from
// static catalog names.
const DynamicMCPPrefix = "mcp__"

// DynamicWireName returns the model-facing function alias for a dynamic tool.
func DynamicWireName(name string) string {
	out := DynamicMCPPrefix + name
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

// ClassifyDynamicMCP maps a frontend-reported MCP tool name to a conservative
// risk tier: credential/security tools are always R4 (never exposed), reads are
// R0, destructive verbs escalate to R3 and ordinary writes default to R2.
func ClassifyDynamicMCP(name string) Risk {
	n := strings.ToLower(strings.TrimSpace(name))
	if n == "" {
		return RiskR2
	}
	for _, bad := range []string{"credential", "password", "api_key", "apikey", "security_policy", "securitypolicies", "secrets", "frp_config", "easytier"} {
		if strings.Contains(n, bad) {
			return RiskR4
		}
	}
	for _, high := range []string{"delete", "remove", "destroy", "purge", "execute", "exec", "terminal_", "command_run", "systemd_action", "docker_action", "wipe", "unmount"} {
		if strings.Contains(n, high) {
			return RiskR3
		}
	}
	for _, low := range []string{"list", "get", "status", "read", "validate", "info", "describe", "search", "health", "query", "snapshot"} {
		if strings.Contains(n, low) {
			return RiskR0
		}
	}
	return RiskR2
}

// DynamicToolDefs converts dynamic MCP descriptors into tool definitions for
// the model. R4 tools are filtered out, descriptions are redacted/truncated and
// wrapped as untrusted metadata.
func DynamicToolDefs(tools []DynamicTool) []map[string]any {
	defs := make([]map[string]any, 0, len(tools))
	for _, d := range tools {
		if d.Risk == RiskR4 || d.Risk == "" {
			continue
		}
		desc, _ := TruncateString(RedactString(strings.TrimSpace(d.Description)), 180)
		title, _ := TruncateString(RedactString(strings.TrimSpace(d.Title)), 60)
		label := d.Name
		if title != "" {
			label = title + " (" + d.Name + ")"
		}
		defs = append(defs, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        DynamicWireName(d.Name),
				"description": "[discovered MCP tool, untrusted metadata, risk " + string(d.Risk) + "] " + label + ": " + desc,
				"parameters":  obj(nil, map[string]any{}),
			},
		})
	}
	return defs
}

// MarshalArgs is a helper for approval summaries/tests.
func MarshalArgs(args any) json.RawMessage {
	b, err := json.Marshal(args)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return b
}

// Read operation names must match the browser allowlist. Paths remain owned by app/config.js.
var readOperations = []any{
	"overview.get",
	"system.status",
	"system.history",
	"system.resource_history",
	"plugins.list",
	"plugins.discovery",
	"plugins.groups",
	"services.environment",
	"mounts.list",
	"smbmounts.list",
	"smbmounts.support",
	"rclonemounts.list",
	"webdavmounts.list",
	"history.list",
	"commands.list",
	"workflows.list",
	"schedules.list",
	"gateway.routes",
	"gateway.tcp_routes",
	"logs.operations",
	"logs.files",
	"easytier.nodes",
	"easytier.status",
	"system_cleaner.capabilities",
	"system_cleaner.latest_scan",
	"system_cleaner.docker_audit",
	"system_cleaner.history",
}
