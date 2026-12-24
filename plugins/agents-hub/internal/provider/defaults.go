package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/agents-hub/internal/interop"
)

// DefaultOptionChoice is one selectable value for a DefaultFieldSchema.
type DefaultOptionChoice struct {
	Value       string `json:"value"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Danger      bool   `json:"danger,omitempty"`
}

// DefaultFieldSchema describes a single configurable default for an agent.
type DefaultFieldSchema struct {
	Key         string                `json:"key"`
	Label       string                `json:"label"`
	Description string                `json:"description,omitempty"`
	Kind        string                `json:"kind"`     // "select" | "bool"
	Category    string                `json:"category"` // "permission" | "behavior" | "model"
	Default     any                   `json:"default"`
	Options     []DefaultOptionChoice `json:"options,omitempty"`
	TargetFile  string                `json:"targetFile,omitempty"`
}

// DefaultsAdapter is the strategy contract for one agent's default-config
// management. Each adapter owns its schema, its target paths, and the read/write
// semantics for its own config file format.
type DefaultsAdapter interface {
	AgentID() string
	Summary() string
	Schema() []DefaultFieldSchema
	TargetPaths(home string, targets TargetSet) []string
	Read(home string, targets TargetSet) (map[string]any, error)
	Apply(home string, targets TargetSet, values map[string]any) ([]string, error)
}

var defaultsAdapters = map[string]DefaultsAdapter{}

func registerDefaultsAdapter(a DefaultsAdapter) {
	defaultsAdapters[a.AgentID()] = a
}

func init() {
	registerDefaultsAdapter(cmdcDefaultsAdapter{})
	registerDefaultsAdapter(claudeDefaultsAdapter{})
	registerDefaultsAdapter(codexDefaultsAdapter{})
	registerDefaultsAdapter(opencodeDefaultsAdapter{})
	registerDefaultsAdapter(dshDefaultsAdapter{})
	registerDefaultsAdapter(aitoolCliDefaultsAdapter{})
	registerDefaultsAdapter(agyDefaultsAdapter{})
	registerDefaultsAdapter(uiAssistantDefaultsAdapter{})
}

// GetDefaultsAdapter returns the strategy for an agent id.
func GetDefaultsAdapter(agent string) (DefaultsAdapter, bool) {
	a, ok := defaultsAdapters[agent]
	return a, ok
}

// SupportedDefaultsAgents lists the registered agent ids in stable order.
func SupportedDefaultsAgents() []string {
	out := make([]string, 0, len(defaultsAdapters))
	for id := range defaultsAdapters {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// ---------- shared helpers ----------

// validateDefaults enforces strict schema conformance: every supplied key must
// be declared, select values must be one of the declared options, and bool
// values must be boolean. Unknown keys and invalid enumerations return errors
// so conflicting fields are never written.
func validateDefaults(schema []DefaultFieldSchema, values map[string]any) error {
	byKey := make(map[string]DefaultFieldSchema, len(schema))
	for _, f := range schema {
		byKey[f.Key] = f
	}
	for key, raw := range values {
		field, ok := byKey[key]
		if !ok {
			return fmt.Errorf("unknown option %q for this agent", key)
		}
		switch field.Kind {
		case "bool":
			if _, ok := raw.(bool); !ok {
				return fmt.Errorf("option %q expects a boolean value", key)
			}
		case "select":
			s, ok := raw.(string)
			if !ok {
				return fmt.Errorf("option %q expects a string value", key)
			}
			found := false
			for _, opt := range field.Options {
				if opt.Value == s {
					found = true
					break
				}
			}
			if !found {
				return fmt.Errorf("option %q value %q is not an allowed choice", key, s)
			}
		default:
			return fmt.Errorf("option %q has unsupported schema kind %q", key, field.Kind)
		}
	}
	return nil
}

// readJSONObject loads a JSON object file, returning an empty map when the file
// does not exist.
func readJSONObject(path string) (map[string]any, error) {
	root := map[string]any{}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return root, nil
		}
		return nil, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return root, nil
	}
	if err := json.Unmarshal(raw, &root); err != nil || root == nil {
		return nil, fmt.Errorf("existing %s is not a valid JSON object: %v", filepath.Base(path), err)
	}
	return root, nil
}

// readJSONObjectWithComments is readJSONObject for files that accept // comments.
func readJSONObjectWithComments(path string) (map[string]any, error) {
	root := map[string]any{}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return root, nil
		}
		return nil, err
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return root, nil
	}
	if err := json.Unmarshal([]byte(stripJSONComments(trimmed)), &root); err != nil || root == nil {
		return nil, fmt.Errorf("existing %s is not a valid JSON object: %v", filepath.Base(path), err)
	}
	return root, nil
}

// writeJSONObjectAtomic merges and atomically writes a JSON object file with
// 0600 permissions via temp-file + rename.
func writeJSONObjectAtomic(path string, doc map[string]any) error {
	data, err := marshalIndent(doc)
	if err != nil {
		return err
	}
	return writeFileAtomic(path, data)
}

func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".agent-defaults-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, 0o600); err != nil {
		return err
	}
	return os.Rename(name, path)
}

// nestedMap returns root[key] as a map, creating it when absent.
func nestedMap(root map[string]any, key string) map[string]any {
	if m, ok := root[key].(map[string]any); ok && m != nil {
		return m
	}
	m := map[string]any{}
	root[key] = m
	return m
}

// nestedDefaultMode reads root.permissions.defaultMode, defaulting to fallback.
func readNestedString(root map[string]any, outer, inner, fallback string) string {
	if m, ok := root[outer].(map[string]any); ok {
		if s, ok := m[inner].(string); ok && s != "" {
			return s
		}
	}
	return fallback
}

func writeNestedString(root map[string]any, outer, inner, value string) {
	nestedMap(root, outer)[inner] = value
}

// ---------- cmdc ----------

type cmdcDefaultsAdapter struct{}

func (cmdcDefaultsAdapter) AgentID() string { return AgentCmdc }

func (cmdcDefaultsAdapter) Summary() string {
	return "读取并写入 Command Code 的 settings.json 与 config.json 默认值"
}

func cmdcDir(home string, targets TargetSet) string {
	if path := strings.TrimSpace(targets[AgentCmdc]); path != "" {
		return filepath.Dir(path)
	}
	return filepath.Join(home, ".commandcode")
}

func (cmdcDefaultsAdapter) TargetPaths(home string, targets TargetSet) []string {
	dir := cmdcDir(home, targets)
	return []string{filepath.Join(dir, "settings.json"), filepath.Join(dir, "config.json")}
}

func (cmdcDefaultsAdapter) Schema() []DefaultFieldSchema {
	return []DefaultFieldSchema{
		{
			Key:         "defaultMode",
			Label:       "默认权限模式",
			Description: "控制工具调用与文件编辑的权限确认策略",
			Kind:        "select",
			Category:    "permission",
			Default:     "default",
			TargetFile:  "~/.commandcode/settings.json",
			Options: []DefaultOptionChoice{
				{Value: "default", Label: "默认询问"},
				{Value: "plan", Label: "规划模式", Description: "只读规划，不执行修改"},
				{Value: "auto-accept", Label: "自动批准文件编辑"},
				{Value: "dont-ask", Label: "免询问", Description: "跳过工具权限确认，全自动放行", Danger: true},
			},
		},
		{
			Key:         "autoCompact",
			Label:       "自动压缩上下文",
			Description: "达到阈值时自动压缩会话上下文的容量档位",
			Kind:        "select",
			Category:    "behavior",
			Default:     "full",
			TargetFile:  "settings.json",
			Options: []DefaultOptionChoice{
				{Value: "full", Label: "自动满额"},
				{Value: "512k", Label: "512K"},
				{Value: "256k", Label: "256K"},
				{Value: "128k", Label: "128K"},
			},
		},
		{
			Key:         "compactMode",
			Label:       "压缩模式",
			Description: "会话压缩采用标准或快速模式",
			Kind:        "select",
			Category:    "behavior",
			Default:     "default",
			TargetFile:  "config.json",
			Options: []DefaultOptionChoice{
				{Value: "default", Label: "标准压缩"},
				{Value: "fast", Label: "快速压缩"},
			},
		},
		{
			Key:         "codemode",
			Label:       "代码模式",
			Description: "控制代码模式的工具暴露范围",
			Kind:        "select",
			Category:    "behavior",
			Default:     "mcp",
			TargetFile:  "config.json",
			Options: []DefaultOptionChoice{
				{Value: "mcp", Label: "仅 MCP 代码模式"},
				{Value: "tools", Label: "全部工具代码模式"},
				{Value: "off", Label: "关闭"},
			},
		},
		{
			Key:         "imageVision",
			Label:       "图像视觉",
			Description: "控制图像视觉能力的启用策略",
			Kind:        "select",
			Category:    "behavior",
			Default:     "ask",
			TargetFile:  "config.json",
			Options: []DefaultOptionChoice{
				{Value: "ask", Label: "按需询问"},
				{Value: "enabled", Label: "启用"},
				{Value: "disabled", Label: "禁用"},
			},
		},
	}
}

func (a cmdcDefaultsAdapter) Read(home string, targets TargetSet) (map[string]any, error) {
	dir := cmdcDir(home, targets)
	settings, err := readJSONObject(filepath.Join(dir, "settings.json"))
	if err != nil {
		return nil, err
	}
	config, err := readJSONObject(filepath.Join(dir, "config.json"))
	if err != nil {
		return nil, err
	}

	out := map[string]any{
		"defaultMode": readNestedString(settings, "permissions", "defaultMode", "default"),
		"autoCompact": "full",
		"compactMode": "default",
		"codemode":    "mcp",
		"imageVision": "ask",
	}

	if ac, ok := settings["autoCompact"].(map[string]any); ok {
		switch v := ac["default"].(type) {
		case float64:
			out["autoCompact"] = cmdcCompactLabel(int64(v))
		case int:
			out["autoCompact"] = cmdcCompactLabel(int64(v))
		case int64:
			out["autoCompact"] = cmdcCompactLabel(v)
		}
	}
	if s, ok := config["compactMode"].(string); ok && s != "" {
		out["compactMode"] = s
	}
	if s, ok := config["codemode"].(string); ok && s != "" {
		out["codemode"] = s
	}
	if b, ok := config["imageVisionEnabled"].(bool); ok {
		if b {
			out["imageVision"] = "enabled"
		} else {
			out["imageVision"] = "disabled"
		}
	}
	return out, nil
}

func cmdcCompactLabel(v int64) string {
	switch v {
	case 512000:
		return "512k"
	case 256000:
		return "256k"
	case 128000:
		return "128k"
	default:
		return "full"
	}
}

func cmdcCompactValue(label string) (int64, bool) {
	switch label {
	case "512k":
		return 512000, true
	case "256k":
		return 256000, true
	case "128k":
		return 128000, true
	default:
		return 0, false
	}
}

func (a cmdcDefaultsAdapter) Apply(home string, targets TargetSet, values map[string]any) ([]string, error) {
	if err := validateDefaults(a.Schema(), values); err != nil {
		return nil, err
	}
	dir := cmdcDir(home, targets)
	settingsPath := filepath.Join(dir, "settings.json")
	configPath := filepath.Join(dir, "config.json")

	settingsTouched := false
	configTouched := false

	settings, err := readJSONObject(settingsPath)
	if err != nil {
		return nil, err
	}
	config, err := readJSONObject(configPath)
	if err != nil {
		return nil, err
	}

	if raw, ok := values["defaultMode"]; ok {
		writeNestedString(settings, "permissions", "defaultMode", raw.(string))
		settingsTouched = true
	}
	if raw, ok := values["autoCompact"]; ok {
		label := raw.(string)
		ac := nestedMap(settings, "autoCompact")
		if v, ok := cmdcCompactValue(label); ok {
			ac["default"] = v
		} else {
			// "full": remove the explicit default; drop autoCompact entirely if empty.
			delete(ac, "default")
			if len(ac) == 0 {
				delete(settings, "autoCompact")
			}
		}
		settingsTouched = true
	}
	if raw, ok := values["compactMode"]; ok {
		config["compactMode"] = raw.(string)
		configTouched = true
	}
	if raw, ok := values["codemode"]; ok {
		config["codemode"] = raw.(string)
		configTouched = true
	}
	if raw, ok := values["imageVision"]; ok {
		switch raw.(string) {
		case "ask":
			delete(config, "imageVisionEnabled")
		case "enabled":
			config["imageVisionEnabled"] = true
		case "disabled":
			config["imageVisionEnabled"] = false
		}
		configTouched = true
	}

	var written []string
	if settingsTouched {
		if err := writeJSONObjectAtomic(settingsPath, settings); err != nil {
			return written, err
		}
		written = append(written, settingsPath)
	}
	if configTouched {
		if err := writeJSONObjectAtomic(configPath, config); err != nil {
			return written, err
		}
		written = append(written, configPath)
	}
	return written, nil
}

// ---------- claude ----------

type claudeDefaultsAdapter struct{}

func (claudeDefaultsAdapter) AgentID() string { return AgentClaude }

func (claudeDefaultsAdapter) Summary() string {
	return "读取并写入 Claude Code 的 settings.json 默认值"
}

func claudeTarget(home string, targets TargetSet) string {
	if path := strings.TrimSpace(targets[AgentClaude]); path != "" {
		return path
	}
	return filepath.Join(home, ".claude", "settings.json")
}

func (claudeDefaultsAdapter) TargetPaths(home string, targets TargetSet) []string {
	return []string{claudeTarget(home, targets)}
}

func (claudeDefaultsAdapter) Schema() []DefaultFieldSchema {
	return []DefaultFieldSchema{
		{
			Key:         "defaultMode",
			Label:       "默认权限模式",
			Description: "控制 Claude Code 的权限确认策略",
			Kind:        "select",
			Category:    "permission",
			Default:     "default",
			Options: []DefaultOptionChoice{
				{Value: "default", Label: "默认询问"},
				{Value: "plan", Label: "规划模式"},
				{Value: "acceptEdits", Label: "自动批准文件编辑"},
				{Value: "dontAsk", Label: "免询问"},
				{Value: "bypassPermissions", Label: "跳过全部权限检查", Description: "全权限模式", Danger: true},
			},
		},
		{
			Key:         "effortLevel",
			Label:       "推理强度",
			Description: "模型推理强度等级",
			Kind:        "select",
			Category:    "model",
			Default:     "",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "跟随默认"},
				{Value: "low", Label: "低"},
				{Value: "medium", Label: "中"},
				{Value: "high", Label: "高"},
				{Value: "max", Label: "最高"},
			},
		},
		{
			Key:         "alwaysThinkingEnabled",
			Label:       "扩展思考",
			Description: "默认开启扩展思考",
			Kind:        "bool",
			Category:    "model",
			Default:     false,
		},
		{
			Key:         "includeCoAuthoredBy",
			Label:       "附带 Co-Authored-By",
			Description: "Git 提交附带 Co-Authored-By 署名",
			Kind:        "bool",
			Category:    "behavior",
			Default:     true,
		},
		{
			Key:         "autoCompactEnabled",
			Label:       "自动压缩上下文",
			Description: "上下文接近窗口上限时自动压缩历史对话（对应 settings.json 的 autoCompactEnabled / env.DISABLE_AUTO_COMPACT）",
			Kind:        "bool",
			Category:    "behavior",
			Default:     true,
		},
		{
			Key:         "autoCompactPct",
			Label:       "自动压缩触发阈值",
			Description: "控制触发自动压缩的上下文占比（写入 env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE）",
			Kind:        "select",
			Category:    "behavior",
			Default:     "",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "跟随默认"},
				{Value: "50", Label: "50%"},
				{Value: "65", Label: "65%"},
				{Value: "75", Label: "75%"},
				{Value: "80", Label: "80%"},
				{Value: "90", Label: "90%"},
			},
		},
		{
			Key:         "autoCompactWindow",
			Label:       "自动压缩触发额度",
			Description: "设置自动压缩上下文的目标 Token 窗口上限（类似 cmdc，写入 settings.json 的 autoCompactWindow）",
			Kind:        "select",
			Category:    "behavior",
			Default:     "",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "跟随默认"},
				{Value: "100k", Label: "100K"},
				{Value: "128k", Label: "128K"},
				{Value: "200k", Label: "200K"},
				{Value: "256k", Label: "256K"},
				{Value: "512k", Label: "512K"},
				{Value: "1m", Label: "1M"},
			},
		},
	}
}

var claudeWindowTokens = map[string]int64{
	"100k": 100000,
	"128k": 128000,
	"200k": 200000,
	"256k": 256000,
	"512k": 512000,
	"1m":   1000000,
}

// claudeWindowLabel maps a token count back to its select value, or "" when the
// count does not match any declared option.
func claudeWindowLabel(tokens int64) string {
	for label, n := range claudeWindowTokens {
		if n == tokens {
			return label
		}
	}
	return ""
}

// claudeParseWindow interprets a raw JSON/env value (float64 integer or a string
// such as "256k"/"256000") into a token count, returning false when unparseable.
func claudeParseWindow(v any) (int64, bool) {
	switch raw := v.(type) {
	case float64:
		return int64(raw), true
	case int:
		return int64(raw), true
	case int64:
		return raw, true
	case string:
		s := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(raw, "_", "")))
		if s == "" {
			return 0, false
		}
		if n, ok := claudeWindowTokens[s]; ok {
			return n, true
		}
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			return n, true
		}
	}
	return 0, false
}

func claudeReadAutoCompactWindow(root map[string]any) string {
	if v, ok := root["autoCompactWindow"]; ok {
		if tokens, ok := claudeParseWindow(v); ok {
			if label := claudeWindowLabel(tokens); label != "" {
				return label
			}
		}
	}
	if env := claudeEnvMap(root); env != nil {
		if tokens, ok := claudeParseWindow(env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]); ok {
			return claudeWindowLabel(tokens)
		}
	}
	return ""
}

func claudeEnvMap(root map[string]any) map[string]any {
	if m, ok := root["env"].(map[string]any); ok && m != nil {
		return m
	}
	return nil
}

func claudeReadAutoCompactPct(root map[string]any) string {
	if env := claudeEnvMap(root); env != nil {
		if s, ok := env["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"].(string); ok {
			for _, allowed := range []string{"50", "65", "75", "80", "90"} {
				if s == allowed {
					return s
				}
			}
		}
	}
	return ""
}

func (a claudeDefaultsAdapter) Read(home string, targets TargetSet) (map[string]any, error) {
	root, err := readJSONObject(claudeTarget(home, targets))
	if err != nil {
		return nil, err
	}
	out := map[string]any{
		"defaultMode":           readNestedString(root, "permissions", "defaultMode", "default"),
		"effortLevel":           "",
		"alwaysThinkingEnabled": false,
		"includeCoAuthoredBy":   true,
		"autoCompactEnabled":    true,
		"autoCompactPct":        claudeReadAutoCompactPct(root),
		"autoCompactWindow":     claudeReadAutoCompactWindow(root),
	}
	if s, ok := root["effortLevel"].(string); ok {
		out["effortLevel"] = s
	}
	if b, ok := root["alwaysThinkingEnabled"].(bool); ok {
		out["alwaysThinkingEnabled"] = b
	}
	if b0, ok := root["includeCoAuthoredBy"].(bool); ok {
		out["includeCoAuthoredBy"] = b0
	}
	if b2, ok := root["autoCompactEnabled"].(bool); ok {
		out["autoCompactEnabled"] = b2
	} else if env := claudeEnvMap(root); env != nil {
		if v, ok := env["DISABLE_AUTO_COMPACT"].(string); ok {
			lower := strings.ToLower(strings.TrimSpace(v))
			if lower == "1" || lower == "true" {
				out["autoCompactEnabled"] = false
			}
		}
	}
	return out, nil
}

func (a claudeDefaultsAdapter) Apply(home string, targets TargetSet, values map[string]any) ([]string, error) {
	if err := validateDefaults(a.Schema(), values); err != nil {
		return nil, err
	}
	path := claudeTarget(home, targets)
	root, err := readJSONObject(path)
	if err != nil {
		return nil, err
	}
	if raw, ok := values["defaultMode"]; ok {
		writeNestedString(root, "permissions", "defaultMode", raw.(string))
	}
	if raw, ok := values["effortLevel"]; ok {
		if s := raw.(string); s == "" {
			delete(root, "effortLevel")
		} else {
			root["effortLevel"] = s
		}
	}
	if raw, ok := values["alwaysThinkingEnabled"]; ok {
		root["alwaysThinkingEnabled"] = raw.(bool)
	}
	if raw, ok := values["includeCoAuthoredBy"]; ok {
		root["includeCoAuthoredBy"] = raw.(bool)
	}
	if raw, ok := values["autoCompactEnabled"]; ok {
		enabled := raw.(bool)
		root["autoCompactEnabled"] = enabled
		if enabled {
			if env := claudeEnvMap(root); env != nil {
				delete(env, "DISABLE_AUTO_COMPACT")
			}
		}
	}
	if raw, ok := values["autoCompactPct"]; ok {
		val := raw.(string)
		if val == "" {
			if env := claudeEnvMap(root); env != nil {
				delete(env, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")
				if len(env) == 0 {
					delete(root, "env")
				}
			}
		} else {
			nestedMap(root, "env")["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"] = val
		}
	}
	if raw, ok := values["autoCompactWindow"]; ok {
		val := raw.(string)
		if val == "" {
			delete(root, "autoCompactWindow")
			if env := claudeEnvMap(root); env != nil {
				delete(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW")
				if len(env) == 0 {
					delete(root, "env")
				}
			}
		} else {
			root["autoCompactWindow"] = claudeWindowTokens[val]
			if env := claudeEnvMap(root); env != nil {
				delete(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW")
				if len(env) == 0 {
					delete(root, "env")
				}
			}
		}
	}
	if err := writeJSONObjectAtomic(path, root); err != nil {
		return nil, err
	}
	return []string{path}, nil
}

// ---------- codex (top-level TOML keys) ----------

type codexDefaultsAdapter struct{}

func (codexDefaultsAdapter) AgentID() string { return AgentCodex }

func (codexDefaultsAdapter) Summary() string {
	return "读取并写入 Codex config.toml 顶层默认值（保留所有 [table] 区块与注释）"
}

func codexTarget(home string, targets TargetSet) string {
	if path := strings.TrimSpace(targets[AgentCodex]); path != "" {
		return path
	}
	return filepath.Join(home, ".codex", "config.toml")
}

func (codexDefaultsAdapter) TargetPaths(home string, targets TargetSet) []string {
	return []string{codexTarget(home, targets)}
}

func (codexDefaultsAdapter) Schema() []DefaultFieldSchema {
	return []DefaultFieldSchema{
		{
			Key:         "approvalPolicy",
			Label:       "审批策略",
			Description: "控制命令执行前的确认策略",
			Kind:        "select",
			Category:    "permission",
			Default:     "on-request",
			Options: []DefaultOptionChoice{
				{Value: "on-request", Label: "按需询问"},
				{Value: "untrusted", Label: "仅信任命令免确认"},
				{Value: "on-failure", Label: "失败时询问"},
				{Value: "never", Label: "从不询问", Description: "全自动放行", Danger: true},
			},
		},
		{
			Key:         "sandboxMode",
			Label:       "沙箱模式",
			Description: "控制文件系统与网络的沙箱限制",
			Kind:        "select",
			Category:    "permission",
			Default:     "workspace-write",
			Options: []DefaultOptionChoice{
				{Value: "workspace-write", Label: "工作区可写"},
				{Value: "read-only", Label: "只读沙箱"},
				{Value: "danger-full-access", Label: "完全访问", Description: "无沙箱限制", Danger: true},
			},
		},
		{
			Key:         "reasoningEffort",
			Label:       "推理强度",
			Description: "模型推理强度等级",
			Kind:        "select",
			Category:    "model",
			Default:     "",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "跟随默认"},
				{Value: "minimal", Label: "最小"},
				{Value: "low", Label: "低"},
				{Value: "medium", Label: "中"},
				{Value: "high", Label: "高"},
				{Value: "xhigh", Label: "最高"},
			},
		},
		{
			Key:         "webSearch",
			Label:       "内置网络搜索",
			Description: "控制 Codex 内置 web_search 工具；第三方网关不支持该工具时应关闭以免报 RESPONSES_FEATURE_NOT_SUPPORTED",
			Kind:        "select",
			Category:    "behavior",
			Default:     "",
			TargetFile:  "~/.codex/config.toml",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "跟随 Codex 默认"},
				{Value: "disabled", Label: "关闭内置搜索", Description: "兼容第三方网关"},
				{Value: "cached", Label: "缓存搜索"},
				{Value: "live", Label: "实时搜索"},
			},
		},
		{
			Key:         "autoCompactLimit",
			Label:       "自动压缩触发额度",
			Description: "达到该 Token 数时触发自动压缩（写入 config.toml 顶层整型 model_auto_compact_token_limit）",
			Kind:        "select",
			Category:    "behavior",
			Default:     "",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "跟随默认"},
				{Value: "128k", Label: "128K"},
				{Value: "200k", Label: "200K"},
				{Value: "256k", Label: "256K"},
				{Value: "512k", Label: "512K"},
				{Value: "900k", Label: "900K"},
			},
		},
	}
}

var codexAutoCompactTokens = map[string]int64{
	"128k": 128000,
	"200k": 200000,
	"256k": 256000,
	"512k": 512000,
	"900k": 900000,
}

// codexKeyMap maps schema keys to their TOML top-level key names.
func codexKeyMap() map[string]string {
	return map[string]string{
		"approvalPolicy":  "approval_policy",
		"sandboxMode":     "sandbox_mode",
		"reasoningEffort": "model_reasoning_effort",
		"webSearch":       "web_search",
	}
}

// codexTopLevelRaw assigns a parsed top-level TOML value. Plain integers (with
// optional underscores) are stored as int64; quoted strings are unquoted.
func codexTopLevelRaw(rawVal string) (any, bool) {
	if v, ok := unquoteTomlString(rawVal); ok {
		return v, true
	}
	compact := strings.ReplaceAll(strings.ReplaceAll(strings.TrimSpace(rawVal), "_", ""), " ", "")
	if n, err := strconv.ParseInt(compact, 10, 64); err == nil {
		return n, true
	}
	return nil, false
}

// codexTopLevel extracts top-level keys from TOML text (before the first table
// header) into a key -> raw value map. Only simple string/int/bool assignments
// are supported, which is all this adapter reads/writes.
func codexTopLevel(text string) map[string]any {
	out := map[string]any{}
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "[") {
			// First table header: stop reading top-level keys.
			break
		}
		eq := strings.Index(trimmed, "=")
		if eq < 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:eq])
		rawVal := strings.TrimSpace(trimmed[eq+1:])
		if strings.Contains(rawVal, "#") {
			rawVal = strings.TrimSpace(strings.SplitN(rawVal, "#", 2)[0])
		}
		if v, ok := codexTopLevelRaw(rawVal); ok {
			out[key] = v
		}
	}
	return out
}

func codexAutoCompactLabel(tokens int64) string {
	for label, n := range codexAutoCompactTokens {
		if n == tokens {
			return label
		}
	}
	return ""
}

func unquoteTomlString(raw string) (string, bool) {
	if len(raw) >= 2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
		if unq, err := strconv.Unquote(raw); err == nil {
			return unq, true
		}
	}
	return "", false
}

func (a codexDefaultsAdapter) Read(home string, targets TargetSet) (map[string]any, error) {
	path := codexTarget(home, targets)
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	top := codexTopLevel(string(raw))
	out := map[string]any{
		"approvalPolicy":   "on-request",
		"sandboxMode":      "workspace-write",
		"reasoningEffort":  "",
		"webSearch":        "",
		"autoCompactLimit": "",
	}
	if v, ok := top["approval_policy"].(string); ok && v != "" {
		out["approvalPolicy"] = v
	}
	if v, ok := top["sandbox_mode"].(string); ok && v != "" {
		out["sandboxMode"] = v
	}
	if v, ok := top["model_reasoning_effort"].(string); ok {
		out["reasoningEffort"] = v
	}
	if v, ok := top["web_search"].(string); ok {
		out["webSearch"] = v
	}
	if n, ok := top["model_auto_compact_token_limit"].(int64); ok {
		if label := codexAutoCompactLabel(n); label != "" {
			out["autoCompactLimit"] = label
		}
	}
	return out, nil
}

func (a codexDefaultsAdapter) Apply(home string, targets TargetSet, values map[string]any) ([]string, error) {
	if err := validateDefaults(a.Schema(), values); err != nil {
		return nil, err
	}
	path := codexTarget(home, targets)
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	text := string(raw)
	keyMap := codexKeyMap()
	for key, value := range values {
		s := value.(string)
		if key == "autoCompactLimit" {
			if s == "" {
				text = codexDeleteTopLevelKey(text, "model_auto_compact_token_limit")
			} else {
				text = codexSetTopLevelIntKey(text, "model_auto_compact_token_limit", codexAutoCompactTokens[s])
			}
			continue
		}
		tomlKey := keyMap[key]
		if tomlKey == "" {
			return nil, fmt.Errorf("unknown option %q", key)
		}
		if s == "" {
			text = codexDeleteTopLevelKey(text, tomlKey)
		} else {
			text = codexSetTopLevelKey(text, tomlKey, s)
		}
	}
	if err := writeFileAtomic(path, []byte(text)); err != nil {
		return nil, err
	}
	return []string{path}, nil
}

// codexTopLevelSPLIT divides TOML text into the top-level head (before the
// first table header) and the remainder, preserving the table sections exactly.
func codexSplitTopLevel(text string) (head, rest string) {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "[") {
			head = strings.Join(lines[:i], "\n")
			if i > 0 && head != "" {
				head += "\n"
			}
			rest = strings.Join(lines[i:], "\n")
			return head, rest
		}
	}
	return text, ""
}

func codexSetTopLevelKey(text, key, value string) string {
	head, rest := codexSplitTopLevel(text)
	line := fmt.Sprintf("%s = %s", key, strconv.Quote(value))
	return codexUpsertTopLevelLine(head, rest, key, line)
}

// codexSetTopLevelIntKey writes a bare TOML integer (no quotes) at the top
// level, preserving every [table] section and comment.
func codexSetTopLevelIntKey(text, key string, value int64) string {
	head, rest := codexSplitTopLevel(text)
	line := fmt.Sprintf("%s = %d", key, value)
	return codexUpsertTopLevelLine(head, rest, key, line)
}

// codexUpsertTopLevelLine replaces an existing top-level assignment line for key
// (or appends one) and rejoins it with the preserved table sections.
func codexUpsertTopLevelLine(head, rest, key, line string) string {
	lines := strings.Split(strings.TrimRight(head, "\n"), "\n")
	if head == "" {
		lines = nil
	}
	found := false
	re := regexp.MustCompile(`^\s*` + regexp.QuoteMeta(key) + `\s*=`)
	for i, l := range lines {
		if re.MatchString(l) {
			lines[i] = line
			found = true
			break
		}
	}
	if !found {
		lines = append(lines, line)
	}
	newHead := strings.Join(lines, "\n")
	if newHead != "" {
		newHead += "\n"
	}
	if rest != "" {
		if newHead != "" && !strings.HasSuffix(newHead, "\n\n") {
			newHead += "\n"
		}
		newHead += rest
	}
	return newHead
}

func codexDeleteTopLevelKey(text, key string) string {
	head, rest := codexSplitTopLevel(text)
	if head == "" {
		return rest
	}
	lines := strings.Split(strings.TrimRight(head, "\n"), "\n")
	re := regexp.MustCompile(`^\s*` + regexp.QuoteMeta(key) + `\s*=`)
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		if re.MatchString(l) {
			continue
		}
		out = append(out, l)
	}
	newHead := strings.Join(out, "\n")
	if newHead != "" {
		newHead += "\n"
	}
	if rest != "" {
		if newHead != "" && !strings.HasSuffix(newHead, "\n\n") {
			newHead += "\n"
		}
		newHead += rest
	}
	return newHead
}

// ---------- opencode ----------

type opencodeDefaultsAdapter struct{}

func (opencodeDefaultsAdapter) AgentID() string { return AgentOpencode }

func (opencodeDefaultsAdapter) Summary() string {
	return "读取并写入 OpenCode 的 opencode.json 默认值"
}

func opencodeTarget(home string, targets TargetSet) string {
	if path := strings.TrimSpace(targets[AgentOpencode]); path != "" {
		return path
	}
	return filepath.Join(home, ".config", "opencode", "opencode.json")
}

func (opencodeDefaultsAdapter) TargetPaths(home string, targets TargetSet) []string {
	return []string{opencodeTarget(home, targets)}
}

func (opencodeDefaultsAdapter) Schema() []DefaultFieldSchema {
	return []DefaultFieldSchema{
		{
			Key:         "permissionMode",
			Label:       "权限模式",
			Description: "控制 OpenCode 的权限放行策略",
			Kind:        "select",
			Category:    "permission",
			Default:     "ask",
			Options: []DefaultOptionChoice{
				{Value: "ask", Label: "默认询问"},
				{Value: "allow", Label: "全部自动放行", Danger: true},
				{Value: "deny", Label: "默认拒绝高危操作"},
			},
		},
		{
			Key:         "share",
			Label:       "会话分享",
			Description: "控制会话分享行为",
			Kind:        "select",
			Category:    "behavior",
			Default:     "manual",
			Options: []DefaultOptionChoice{
				{Value: "manual", Label: "手动分享"},
				{Value: "auto", Label: "自动分享"},
				{Value: "disabled", Label: "禁用分享"},
			},
		},
		{
			Key:         "autoupdate",
			Label:       "自动更新",
			Description: "自动检查更新",
			Kind:        "bool",
			Category:    "behavior",
			Default:     true,
		},
		{
			Key:         "compactionAuto",
			Label:       "自动压缩上下文",
			Description: "接近上下文窗口上限时自动压缩历史对话（对应 compaction.auto）",
			Kind:        "bool",
			Category:    "behavior",
			Default:     true,
		},
		{
			Key:         "compactionBuffer",
			Label:       "自动压缩预留缓冲额度",
			Description: "触发自动压缩前保留的安全缓冲空间（写入 compaction.buffer，兼容回读旧 compaction.reserved）",
			Kind:        "select",
			Category:    "behavior",
			Default:     "",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "跟随默认"},
				{Value: "10k", Label: "10K tokens"},
				{Value: "20k", Label: "20K tokens"},
				{Value: "32k", Label: "32K tokens"},
				{Value: "64k", Label: "64K tokens"},
				{Value: "20%", Label: "20% 窗口"},
			},
		},
	}
}

var opencodeBufferTokens = map[string]int64{
	"10k": 10000,
	"20k": 20000,
	"32k": 32000,
	"64k": 64000,
}

// opencodeBufferLabel maps a stored buffer value (int64/float64 token count or a
// "20%" style string) back to its select option value, or "" when unmatched.
func opencodeBufferLabel(v any) string {
	switch raw := v.(type) {
	case string:
		s := strings.ToLower(strings.TrimSpace(raw))
		if s == "20%" {
			return "20%"
		}
		if n, err := strconv.ParseInt(strings.ReplaceAll(s, "_", ""), 10, 64); err == nil {
			return opencodeBufferLabelForTokens(n)
		}
	case int64:
		return opencodeBufferLabelForTokens(raw)
	case int:
		return opencodeBufferLabelForTokens(int64(raw))
	case float64:
		return opencodeBufferLabelForTokens(int64(raw))
	}
	return ""
}

func opencodeBufferLabelForTokens(n int64) string {
	for label, tokens := range opencodeBufferTokens {
		if tokens == n {
			return label
		}
	}
	return ""
}

func opencodePermissionRead(root map[string]any) string {
	switch v := root["permission"].(type) {
	case string:
		if v != "" {
			return v
		}
	case map[string]any:
		if s, ok := v["*"].(string); ok && s != "" {
			return s
		}
	}
	return "ask"
}

func (a opencodeDefaultsAdapter) Read(home string, targets TargetSet) (map[string]any, error) {
	root, err := readJSONObjectWithComments(opencodeTarget(home, targets))
	if err != nil {
		return nil, err
	}
	out := map[string]any{
		"permissionMode":   opencodePermissionRead(root),
		"share":            "manual",
		"autoupdate":       true,
		"compactionAuto":   true,
		"compactionBuffer": "",
	}
	if s, ok := root["share"].(string); ok && s != "" {
		out["share"] = s
	}
	if b, ok := root["autoupdate"].(bool); ok {
		out["autoupdate"] = b
	}
	if cmp, ok := root["compaction"].(map[string]any); ok {
		if b, ok := cmp["auto"].(bool); ok {
			out["compactionAuto"] = b
		}
		buffer, hasBuffer := cmp["buffer"]
		if !hasBuffer {
			buffer = cmp["reserved"]
		}
		if label := opencodeBufferLabel(buffer); label != "" {
			out["compactionBuffer"] = label
		}
	}
	return out, nil
}

func (a opencodeDefaultsAdapter) Apply(home string, targets TargetSet, values map[string]any) ([]string, error) {
	if err := validateDefaults(a.Schema(), values); err != nil {
		return nil, err
	}
	path := opencodeTarget(home, targets)
	root, err := readJSONObjectWithComments(path)
	if err != nil {
		return nil, err
	}
	if raw, ok := values["permissionMode"]; ok {
		mode := raw.(string)
		if m, isMap := root["permission"].(map[string]any); isMap {
			m["*"] = mode
		} else {
			root["permission"] = mode
		}
	}
	if raw, ok := values["share"]; ok {
		root["share"] = raw.(string)
	}
	if raw, ok := values["autoupdate"]; ok {
		root["autoupdate"] = raw.(bool)
	}
	if autoRaw, ok := values["compactionAuto"]; ok {
		cmp := nestedMap(root, "compaction")
		cmp["auto"] = autoRaw.(bool)
	}
	if bufRaw, ok := values["compactionBuffer"]; ok {
		val := bufRaw.(string)
		cmp, _ := root["compaction"].(map[string]any)
		if val == "" {
			if cmp != nil {
				delete(cmp, "buffer")
				delete(cmp, "reserved")
				if len(cmp) == 0 {
					delete(root, "compaction")
				}
			}
		} else {
			if cmp == nil {
				cmp = nestedMap(root, "compaction")
			}
			if n, isTokens := opencodeBufferTokens[val]; isTokens {
				cmp["buffer"] = n
			} else {
				cmp["buffer"] = val
			}
			delete(cmp, "reserved")
		}
	}
	if err := writeJSONObjectAtomic(path, root); err != nil {
		return nil, err
	}
	return []string{path}, nil
}

// ---------- dsh (read-only informational) ----------

type dshDefaultsAdapter struct{}

func (dshDefaultsAdapter) AgentID() string { return AgentDsh }

func (dshDefaultsAdapter) Summary() string {
	return "DSH 的权限模式由单次会话参数 --permission-mode 控制，暂不提供标准化持久化默认字段"
}

func (dshDefaultsAdapter) Schema() []DefaultFieldSchema { return []DefaultFieldSchema{} }

func (dshDefaultsAdapter) TargetPaths(home string, targets TargetSet) []string {
	if path := strings.TrimSpace(targets[AgentDsh]); path != "" {
		return []string{path}
	}
	return []string{filepath.Join(home, ".dsh", "config.json")}
}

func (dshDefaultsAdapter) Read(_ string, _ TargetSet) (map[string]any, error) {
	return map[string]any{}, nil
}

func (dshDefaultsAdapter) Apply(_ string, _ TargetSet, _ map[string]any) ([]string, error) {
	return nil, fmt.Errorf("dsh 暂不支持写入默认值：权限模式由单次会话参数 --permission-mode 控制")
}

// ---------- aitoolcli (pointer-only config) ----------

type aitoolCliDefaultsAdapter struct{}

func (aitoolCliDefaultsAdapter) AgentID() string { return AgentAitoolCLI }

func (aitoolCliDefaultsAdapter) Summary() string {
	return "AITool CLI 的 context.json 仅保存端点与默认模型指针，模型凭据由 ServiceHost 或环境变量持有"
}

func (aitoolCliDefaultsAdapter) Schema() []DefaultFieldSchema { return []DefaultFieldSchema{} }

func (aitoolCliDefaultsAdapter) TargetPaths(home string, targets TargetSet) []string {
	if path := strings.TrimSpace(targets[AgentAitoolCLI]); path != "" {
		return []string{path}
	}
	if volume := strings.TrimSpace(os.Getenv("LWT_VOLUME_AITOOLCLI")); volume != "" {
		return []string{filepath.Join(volume, "home", ".aitool", "context.json")}
	}
	return []string{filepath.Join(home, ".aitool", "context.json")}
}

func (aitoolCliDefaultsAdapter) Read(_ string, _ TargetSet) (map[string]any, error) {
	return map[string]any{}, nil
}

func (aitoolCliDefaultsAdapter) Apply(_ string, _ TargetSet, _ map[string]any) ([]string, error) {
	return nil, fmt.Errorf("aitoolcli 默认值通过 Provider 渲染管理，请使用 Provider 配置")
}

// ---------- agy ----------

type agyDefaultsAdapter struct{}

func (agyDefaultsAdapter) AgentID() string { return AgentAgy }

func (agyDefaultsAdapter) Summary() string {
	return "读取并写入 Antigravity CLI (agy) 的 ~/.gemini/antigravity-cli/settings.json 默认配置"
}

func agyTarget(home string, targets TargetSet) string {
	if path := strings.TrimSpace(targets[AgentAgy]); path != "" {
		return path
	}
	return filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
}

func (agyDefaultsAdapter) TargetPaths(home string, targets TargetSet) []string {
	return []string{agyTarget(home, targets)}
}

func (agyDefaultsAdapter) Schema() []DefaultFieldSchema {
	return []DefaultFieldSchema{
		{
			Key:         "agentMode",
			Label:       "默认执行模式",
			Description: "控制 Antigravity CLI 的默认执行模式",
			Kind:        "select",
			Category:    "permission",
			TargetFile:  "~/.gemini/antigravity-cli/settings.json",
			Default:     "",
			Options: []DefaultOptionChoice{
				{Value: "", Label: "标准默认模式"},
				{Value: "auto", Label: "自动模式", Description: "沙箱内自动执行并智能放行"},
				{Value: "accept-edits", Label: "自动批准工作区文件编辑"},
				{Value: "plan", Label: "规划模式", Description: "先研究再动手"},
			},
		},
		{
			Key:         "toolPermission",
			Label:       "工具权限策略",
			Description: "控制工具调用的权限放行策略",
			Kind:        "select",
			Category:    "permission",
			TargetFile:  "~/.gemini/antigravity-cli/settings.json",
			Default:     "request-review",
			Options: []DefaultOptionChoice{
				{Value: "request-review", Label: "默认询问", Description: "写操作/命令/MCP 需确认"},
				{Value: "proceed-in-sandbox", Label: "沙箱内自动放行", Description: "沙箱内命令自动放行"},
				{Value: "always-proceed", Label: "自动放行全部工具", Description: "全部命令/网络/MCP 自动放行", Danger: true},
				{Value: "strict", Label: "严格模式", Description: "每次工具调用均需确认"},
			},
		},
		{
			Key:         "allowNonWorkspaceAccess",
			Label:       "允许访问工作区外文件",
			Description: "允许访问工作区之外的文件",
			Kind:        "bool",
			Category:    "permission",
			TargetFile:  "~/.gemini/antigravity-cli/settings.json",
			Default:     false,
		},
		{
			Key:         "enableTerminalSandbox",
			Label:       "启用终端沙箱",
			Description: "启用终端沙箱隔离",
			Kind:        "bool",
			Category:    "permission",
			TargetFile:  "~/.gemini/antigravity-cli/settings.json",
			Default:     false,
		},
		{
			Key:         "showThinking",
			Label:       "默认展开思考过程",
			Description: "默认展开模型思考过程",
			Kind:        "bool",
			Category:    "behavior",
			TargetFile:  "~/.gemini/antigravity-cli/settings.json",
			Default:     false,
		},
	}
}

func (a agyDefaultsAdapter) Read(home string, targets TargetSet) (map[string]any, error) {
	root, err := readJSONObject(agyTarget(home, targets))
	if err != nil {
		return nil, err
	}
	out := map[string]any{
		"agentMode":               "",
		"toolPermission":          "request-review",
		"allowNonWorkspaceAccess": false,
		"enableTerminalSandbox":   false,
		"showThinking":            false,
	}
	if s, ok := root["agentMode"].(string); ok && s != "" {
		out["agentMode"] = s
	}
	if s, ok := root["toolPermission"].(string); ok && s != "" {
		out["toolPermission"] = s
	}
	if b, ok := root["allowNonWorkspaceAccess"].(bool); ok {
		out["allowNonWorkspaceAccess"] = b
	}
	if b, ok := root["enableTerminalSandbox"].(bool); ok {
		out["enableTerminalSandbox"] = b
	}
	if b, ok := root["showThinking"].(bool); ok {
		out["showThinking"] = b
	}
	return out, nil
}

func (a agyDefaultsAdapter) Apply(home string, targets TargetSet, values map[string]any) ([]string, error) {
	if err := validateDefaults(a.Schema(), values); err != nil {
		return nil, err
	}
	path := agyTarget(home, targets)
	root, err := readJSONObject(path)
	if err != nil {
		return nil, err
	}
	if raw, ok := values["agentMode"]; ok {
		if s := raw.(string); s == "" {
			delete(root, "agentMode")
		} else {
			root["agentMode"] = s
		}
	}
	if raw, ok := values["toolPermission"]; ok {
		root["toolPermission"] = raw.(string)
	}
	if raw, ok := values["allowNonWorkspaceAccess"]; ok {
		root["allowNonWorkspaceAccess"] = raw.(bool)
	}
	if raw, ok := values["enableTerminalSandbox"]; ok {
		root["enableTerminalSandbox"] = raw.(bool)
	}
	if raw, ok := values["showThinking"]; ok {
		root["showThinking"] = raw.(bool)
	}
	if err := writeJSONObjectAtomic(path, root); err != nil {
		return nil, err
	}
	return []string{path}, nil
}

// ---------- ui-assistant (plugin-managed, read-only) ----------

type uiAssistantDefaultsAdapter struct{}

func (uiAssistantDefaultsAdapter) AgentID() string { return AgentUIAssistant }

func (uiAssistantDefaultsAdapter) Summary() string {
	return "ui-assistant 的模型与 MCP 配置由插件托管，请通过模型 Provider / MCP 管理页面修改"
}

func (uiAssistantDefaultsAdapter) Schema() []DefaultFieldSchema { return []DefaultFieldSchema{} }

func (uiAssistantDefaultsAdapter) TargetPaths(_ string, _ TargetSet) []string {
	return []string{PluginTargetUIAssistant}
}

func (uiAssistantDefaultsAdapter) Read(_ string, _ TargetSet) (map[string]any, error) {
	out := map[string]any{}
	client, err := interop.NewFromEnv()
	if err != nil {
		return out, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	status, err := client.Status(ctx)
	if err != nil {
		return out, nil
	}
	out["plugin"] = status.Plugin
	out["version"] = status.Version
	out["managedBy"] = status.Model.ManagedBy
	out["provider"] = status.Model.Provider
	out["baseUrl"] = status.Model.BaseURL
	out["model"] = status.Model.Model
	out["contextWindow"] = status.Model.ContextWindow
	out["hasKey"] = status.Model.HasKey
	out["mcpServerCount"] = status.MCP.ServerCount
	out["mcpToolCount"] = status.MCP.ToolCount
	return out, nil
}

func (uiAssistantDefaultsAdapter) Apply(_ string, _ TargetSet, _ map[string]any) ([]string, error) {
	return nil, fmt.Errorf("ui-assistant 由插件托管，请在模型 Provider / MCP 管理页面修改")
}
