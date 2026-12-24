package provider

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testTargets(t *testing.T, home string) TargetSet {
	t.Helper()
	return DefaultTargets(home)
}

func TestDefaultsCmdcReadWrite(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	dir := filepath.Dir(targets[AgentCmdc])
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(dir, "settings.json")
	configPath := filepath.Join(dir, "config.json")
	if err := os.WriteFile(settingsPath, []byte(`{"withoutAccount":true,"provider":{"x":{"api":"openai"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(configPath, []byte(`{"compactMode":"default"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, ok := GetDefaultsAdapter(AgentCmdc)
	if !ok {
		t.Fatal("cmdc adapter not registered")
	}
	// Defaults before any writes.
	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["defaultMode"] != "default" || vals["autoCompact"] != "full" || vals["compactMode"] != "default" || vals["codemode"] != "mcp" || vals["imageVision"] != "ask" {
		t.Fatalf("unexpected cmdc defaults: %#v", vals)
	}

	written, err := adapter.Apply(home, targets, map[string]any{
		"defaultMode": "dont-ask",
		"autoCompact": "256k",
		"compactMode": "fast",
		"codemode":    "tools",
		"imageVision": "enabled",
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if len(written) != 2 {
		t.Fatalf("written = %v, want 2 files", written)
	}

	var settings map[string]any
	raw, _ := os.ReadFile(settingsPath)
	if err := json.Unmarshal(raw, &settings); err != nil {
		t.Fatal(err)
	}
	perms, _ := settings["permissions"].(map[string]any)
	if perms["defaultMode"] != "dont-ask" {
		t.Errorf("permissions.defaultMode = %v, want dont-ask", perms["defaultMode"])
	}
	ac, _ := settings["autoCompact"].(map[string]any)
	if v, ok := ac["default"].(float64); !ok || int64(v) != 256000 {
		t.Errorf("autoCompact.default = %v, want 256000", ac["default"])
	}
	if settings["withoutAccount"] != true {
		t.Error("withoutAccount not preserved")
	}
	if _, ok := settings["provider"]; !ok {
		t.Error("provider field not preserved")
	}

	var config map[string]any
	raw, _ = os.ReadFile(configPath)
	if err := json.Unmarshal(raw, &config); err != nil {
		t.Fatal(err)
	}
	if config["compactMode"] != "fast" || config["codemode"] != "tools" || config["imageVisionEnabled"] != true {
		t.Errorf("unexpected config.json: %#v", config)
	}

	// Read back reflects written values.
	vals, err = adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["defaultMode"] != "dont-ask" || vals["autoCompact"] != "256k" || vals["compactMode"] != "fast" || vals["codemode"] != "tools" || vals["imageVision"] != "enabled" {
		t.Errorf("round-trip mismatch: %#v", vals)
	}

	// autoCompact "full" removes the explicit default key.
	if _, err := adapter.Apply(home, targets, map[string]any{"autoCompact": "full"}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(settingsPath)
	settings = map[string]any{}
	if err := json.Unmarshal(raw, &settings); err != nil {
		t.Fatal(err)
	}
	if _, ok := settings["autoCompact"]; ok {
		t.Errorf("autoCompact not removed on full: %#v", settings["autoCompact"])
	}
	// imageVision "ask" removes imageVisionEnabled.
	if _, err := adapter.Apply(home, targets, map[string]any{"imageVision": "ask"}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(configPath)
	config = map[string]any{}
	if err := json.Unmarshal(raw, &config); err != nil {
		t.Fatal(err)
	}
	if _, ok := config["imageVisionEnabled"]; ok {
		t.Error("imageVisionEnabled not removed on ask")
	}
}

func TestDefaultsClaudeReadWrite(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentClaude]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"env":{"ANTHROPIC_MODEL":"m"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, _ := GetDefaultsAdapter(AgentClaude)
	written, err := adapter.Apply(home, targets, map[string]any{
		"defaultMode":           "bypassPermissions",
		"effortLevel":           "high",
		"alwaysThinkingEnabled": true,
		"includeCoAuthoredBy":   false,
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if len(written) != 1 {
		t.Fatalf("written = %v", written)
	}

	var root map[string]any
	raw, _ := os.ReadFile(path)
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatal(err)
	}
	perms, _ := root["permissions"].(map[string]any)
	if perms["defaultMode"] != "bypassPermissions" {
		t.Errorf("defaultMode = %v", perms["defaultMode"])
	}
	if root["effortLevel"] != "high" || root["alwaysThinkingEnabled"] != true || root["includeCoAuthoredBy"] != false {
		t.Errorf("unexpected claude settings: %#v", root)
	}
	env, _ := root["env"].(map[string]any)
	if env["ANTHROPIC_MODEL"] != "m" {
		t.Error("env field not preserved")
	}

	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["defaultMode"] != "bypassPermissions" || vals["effortLevel"] != "high" || vals["alwaysThinkingEnabled"] != true || vals["includeCoAuthoredBy"] != false {
		t.Errorf("round-trip mismatch: %#v", vals)
	}

	// effortLevel "" deletes the key.
	if _, err := adapter.Apply(home, targets, map[string]any{"effortLevel": ""}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(path)
	root = map[string]any{}
	_ = json.Unmarshal(raw, &root)
	if _, ok := root["effortLevel"]; ok {
		t.Error("effortLevel not deleted on empty value")
	}
}

func TestDefaultsCodexPreservesTables(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentCodex]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	existing := `# top comment
approval_policy = "on-request"
model = "gpt-5"

[mcp_servers.demo]
command = "demo"

# BEGIN LWT_AGENTS_HUB_MCP
# END LWT_AGENTS_HUB_MCP

[model_providers.gw]
base_url = "https://example.com"
wire_api = "responses"
`
	if err := os.WriteFile(path, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, _ := GetDefaultsAdapter(AgentCodex)
	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["approvalPolicy"] != "on-request" || vals["sandboxMode"] != "workspace-write" || vals["reasoningEffort"] != "" {
		t.Fatalf("unexpected codex defaults: %#v", vals)
	}

	if _, err := adapter.Apply(home, targets, map[string]any{
		"approvalPolicy":  "never",
		"sandboxMode":     "danger-full-access",
		"reasoningEffort": "high",
	}); err != nil {
		t.Fatalf("apply: %v", err)
	}

	raw, _ := os.ReadFile(path)
	text := string(raw)
	for _, want := range []string{
		`approval_policy = "never"`,
		`sandbox_mode = "danger-full-access"`,
		`model_reasoning_effort = "high"`,
		`model = "gpt-5"`,
		`[mcp_servers.demo]`,
		`# BEGIN LWT_AGENTS_HUB_MCP`,
		`[model_providers.gw]`,
		`wire_api = "responses"`,
		`# top comment`,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("config.toml missing %q:\n%s", want, text)
		}
	}

	vals, _ = adapter.Read(home, targets)
	if vals["approvalPolicy"] != "never" || vals["sandboxMode"] != "danger-full-access" || vals["reasoningEffort"] != "high" {
		t.Errorf("round-trip mismatch: %#v", vals)
	}

	// Empty reasoningEffort deletes the top-level key but keeps tables.
	if _, err := adapter.Apply(home, targets, map[string]any{"reasoningEffort": ""}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(path)
	text = string(raw)
	if strings.Contains(text, "model_reasoning_effort") {
		t.Errorf("model_reasoning_effort not deleted:\n%s", text)
	}
	if !strings.Contains(text, `[mcp_servers.demo]`) || !strings.Contains(text, `[model_providers.gw]`) {
		t.Errorf("tables lost after delete:\n%s", text)
	}
}

func TestDefaultsCodexWebSearch(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentCodex]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("model = \"gpt-5\"\n\n[model_providers.gw]\nbase_url = \"https://example.com\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, _ := GetDefaultsAdapter(AgentCodex)
	var hasWebSearch bool
	for _, f := range adapter.Schema() {
		if f.Key == "webSearch" {
			hasWebSearch = true
			if f.Kind != "select" || f.Category != "behavior" || f.TargetFile != "~/.codex/config.toml" || f.Default != "" {
				t.Errorf("webSearch schema mismatch: %#v", f)
			}
			allowed := map[string]bool{"": true, "disabled": true, "cached": true, "live": true}
			if len(f.Options) != len(allowed) {
				t.Errorf("webSearch options = %#v", f.Options)
			}
			for _, opt := range f.Options {
				if !allowed[opt.Value] {
					t.Errorf("unexpected webSearch option %q", opt.Value)
				}
			}
		}
	}
	if !hasWebSearch {
		t.Fatal("codex schema missing webSearch field")
	}

	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["webSearch"] != "" {
		t.Errorf("webSearch default = %v, want empty", vals["webSearch"])
	}

	if _, err := adapter.Apply(home, targets, map[string]any{"webSearch": "disabled"}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	text := string(raw)
	if !strings.Contains(text, `web_search = "disabled"`) {
		t.Errorf("web_search not written:\n%s", text)
	}
	if !strings.Contains(text, `[model_providers.gw]`) {
		t.Errorf("table lost:\n%s", text)
	}
	vals, _ = adapter.Read(home, targets)
	if vals["webSearch"] != "disabled" {
		t.Errorf("round-trip webSearch = %v, want disabled", vals["webSearch"])
	}

	// Empty value deletes the top-level key.
	if _, err := adapter.Apply(home, targets, map[string]any{"webSearch": ""}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(path)
	if strings.Contains(string(raw), "web_search") {
		t.Errorf("web_search not deleted:\n%s", raw)
	}
	vals, _ = adapter.Read(home, targets)
	if vals["webSearch"] != "" {
		t.Errorf("webSearch after delete = %v, want empty", vals["webSearch"])
	}

	// Invalid value rejected.
	if _, err := adapter.Apply(home, targets, map[string]any{"webSearch": "always"}); err == nil {
		t.Error("invalid webSearch value accepted")
	}
}

func TestDefaultsOpencodeStringAndMapPermission(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentOpencode]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{
  // comment tolerated
  "permission": "ask",
  "autoupdate": true
}`), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, _ := GetDefaultsAdapter(AgentOpencode)
	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["permissionMode"] != "ask" || vals["share"] != "manual" || vals["autoupdate"] != true {
		t.Fatalf("unexpected opencode defaults: %#v", vals)
	}

	// String permission -> stays a string.
	if _, err := adapter.Apply(home, targets, map[string]any{
		"permissionMode": "allow",
		"share":          "auto",
		"autoupdate":     false,
	}); err != nil {
		t.Fatal(err)
	}
	var root map[string]any
	raw, _ := os.ReadFile(path)
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatal(err)
	}
	if root["permission"] != "allow" || root["share"] != "auto" || root["autoupdate"] != false {
		t.Errorf("unexpected opencode.json: %#v", root)
	}

	// Map permission -> updates the "*" entry, preserves granular rules.
	if err := os.WriteFile(path, []byte(`{"permission":{"*":"ask","bash":"deny"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	vals, err = adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["permissionMode"] != "ask" {
		t.Errorf("map read permissionMode = %v, want ask", vals["permissionMode"])
	}
	if _, err := adapter.Apply(home, targets, map[string]any{"permissionMode": "deny"}); err != nil {
		t.Fatal(err)
	}
	root = map[string]any{}
	raw, _ = os.ReadFile(path)
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatal(err)
	}
	perm, _ := root["permission"].(map[string]any)
	if perm["*"] != "deny" || perm["bash"] != "deny" {
		t.Errorf("map permission not updated/preserved: %#v", perm)
	}
}

func TestDefaultsCrossAgentIsolation(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)

	cmdc, _ := GetDefaultsAdapter(AgentCmdc)
	// Claude-only option rejected by cmdc.
	if _, err := cmdc.Apply(home, targets, map[string]any{"effortLevel": "bypassPermissions"}); err == nil {
		t.Error("cmdc accepted claude option effortLevel")
	}
	if _, err := cmdc.Apply(home, targets, map[string]any{"defaultMode": "bypassPermissions"}); err == nil {
		t.Error("cmdc accepted claude defaultMode value bypassPermissions")
	}
	if _, err := cmdc.Apply(home, targets, map[string]any{"sandboxMode": "read-only"}); err == nil {
		t.Error("cmdc accepted codex option sandboxMode")
	}
	// No conflicting file should have been created.
	dir := filepath.Dir(targets[AgentCmdc])
	if _, err := os.Stat(filepath.Join(dir, "settings.json")); err == nil {
		t.Error("cmdc wrote settings.json after rejected apply")
	}

	// claude rejects cmdc's dont-ask enum.
	claude, _ := GetDefaultsAdapter(AgentClaude)
	if _, err := claude.Apply(home, targets, map[string]any{"defaultMode": "dont-ask"}); err == nil {
		t.Error("claude accepted cmdc enum dont-ask")
	}
	// claude rejects bool field with a string.
	if _, err := claude.Apply(home, targets, map[string]any{"alwaysThinkingEnabled": "yes"}); err == nil {
		t.Error("claude accepted non-bool for bool field")
	}
	// codex rejects unknown key.
	codex, _ := GetDefaultsAdapter(AgentCodex)
	if _, err := codex.Apply(home, targets, map[string]any{"defaultMode": "plan"}); err == nil {
		t.Error("codex accepted claude option defaultMode")
	}

	// dsh blocks writes entirely.
	dsh, ok := GetDefaultsAdapter(AgentDsh)
	if !ok {
		t.Fatal("dsh adapter not registered")
	}
	if len(dsh.Schema()) != 0 {
		t.Errorf("dsh schema should be empty, got %d", len(dsh.Schema()))
	}
	if dsh.Summary() == "" {
		t.Error("dsh summary should explain read-only status")
	}
	if _, err := dsh.Apply(home, targets, map[string]any{}); err == nil {
		t.Error("dsh Apply should return an error blocking writes")
	}

	// agy rejects unknown keys and invalid enum values.
	agy, ok := GetDefaultsAdapter(AgentAgy)
	if !ok {
		t.Fatal("agy adapter not registered")
	}
	if len(agy.Schema()) != 5 {
		t.Errorf("agy schema should have 5 fields, got %d", len(agy.Schema()))
	}
	if _, err := agy.Apply(home, targets, map[string]any{"defaultMode": "plan"}); err == nil {
		t.Error("agy accepted unknown claude option defaultMode")
	}
	if _, err := agy.Apply(home, targets, map[string]any{"toolPermission": "invalid-mode"}); err == nil {
		t.Error("agy accepted invalid toolPermission")
	}
}

func TestDefaultsClaudeAutoCompactWindow(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentClaude]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	// Env-only configuration should be read as a fallback.
	if err := os.WriteFile(path, []byte(`{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"256000"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, _ := GetDefaultsAdapter(AgentClaude)
	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["autoCompactWindow"] != "256k" {
		t.Fatalf("env fallback autoCompactWindow = %v, want 256k", vals["autoCompactWindow"])
	}

	// Writing an option stores an integer and clears the env override.
	if _, err := adapter.Apply(home, targets, map[string]any{"autoCompactWindow": "1m"}); err != nil {
		t.Fatal(err)
	}
	var root map[string]any
	raw, _ := os.ReadFile(path)
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatal(err)
	}
	if v, ok := root["autoCompactWindow"].(float64); !ok || int64(v) != 1000000 {
		t.Errorf("autoCompactWindow = %v, want 1000000", root["autoCompactWindow"])
	}
	if env, ok := root["env"].(map[string]any); ok {
		if _, exists := env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]; exists {
			t.Error("env CLAUDE_CODE_AUTO_COMPACT_WINDOW not cleared on write")
		}
	}

	// String-form values in settings.json are tolerated on read.
	if err := os.WriteFile(path, []byte(`{"autoCompactWindow":"256k"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if v, _ := adapter.Read(home, targets); v["autoCompactWindow"] != "256k" {
		t.Errorf("string autoCompactWindow read = %v, want 256k", v["autoCompactWindow"])
	}

	// Empty value deletes both the key and the env override.
	if err := os.WriteFile(path, []byte(`{"autoCompactWindow":128000,"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"128000"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := adapter.Apply(home, targets, map[string]any{"autoCompactWindow": ""}); err != nil {
		t.Fatal(err)
	}
	root = map[string]any{}
	raw, _ = os.ReadFile(path)
	_ = json.Unmarshal(raw, &root)
	if _, ok := root["autoCompactWindow"]; ok {
		t.Error("autoCompactWindow not deleted on empty value")
	}
	if _, ok := root["env"]; ok {
		t.Errorf("env not removed when emptied: %#v", root["env"])
	}
	if _, err := adapter.Apply(home, targets, map[string]any{"autoCompactWindow": "64k"}); err == nil {
		t.Error("invalid autoCompactWindow value accepted")
	}
}

func TestDefaultsCodexAutoCompactLimit(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentCodex]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	existing := `model = "gpt-5"
model_auto_compact_token_limit = 200_000 # trigger

[model_providers.gw]
base_url = "https://example.com"
`
	if err := os.WriteFile(path, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, _ := GetDefaultsAdapter(AgentCodex)
	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["autoCompactLimit"] != "200k" {
		t.Fatalf("autoCompactLimit = %v, want 200k", vals["autoCompactLimit"])
	}

	// Writing must produce a bare (unquoted) TOML integer.
	if _, err := adapter.Apply(home, targets, map[string]any{"autoCompactLimit": "256k"}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	text := string(raw)
	if !strings.Contains(text, "model_auto_compact_token_limit = 256000") {
		t.Errorf("top-level int not written bare:\n%s", text)
	}
	if strings.Contains(text, `model_auto_compact_token_limit = "`) {
		t.Errorf("model_auto_compact_token_limit written as string:\n%s", text)
	}
	if !strings.Contains(text, "[model_providers.gw]") {
		t.Errorf("table lost:\n%s", text)
	}
	vals, _ = adapter.Read(home, targets)
	if vals["autoCompactLimit"] != "256k" {
		t.Errorf("round-trip autoCompactLimit = %v, want 256k", vals["autoCompactLimit"])
	}

	// Empty value deletes the top-level key while preserving tables.
	if _, err := adapter.Apply(home, targets, map[string]any{"autoCompactLimit": ""}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(path)
	text = string(raw)
	if strings.Contains(text, "model_auto_compact_token_limit") {
		t.Errorf("model_auto_compact_token_limit not deleted:\n%s", text)
	}
	if !strings.Contains(text, "[model_providers.gw]") {
		t.Errorf("table lost after delete:\n%s", text)
	}
	if vals, _ = adapter.Read(home, targets); vals["autoCompactLimit"] != "" {
		t.Errorf("autoCompactLimit after delete = %v, want empty", vals["autoCompactLimit"])
	}
}

func TestDefaultsOpencodeCompaction(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentOpencode]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	// Legacy "reserved" key plus unrelated compaction fields that must survive.
	if err := os.WriteFile(path, []byte(`{"compaction":{"auto":false,"reserved":32000,"keep":"all"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, _ := GetDefaultsAdapter(AgentOpencode)
	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["compactionAuto"] != false || vals["compactionBuffer"] != "32k" {
		t.Fatalf("unexpected compaction read: %#v", vals)
	}

	var root map[string]any
	// Integer buffer form.
	if _, err := adapter.Apply(home, targets, map[string]any{"compactionAuto": true, "compactionBuffer": "64k"}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	root = map[string]any{}
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatal(err)
	}
	cmp, _ := root["compaction"].(map[string]any)
	if v, ok := cmp["buffer"].(float64); !ok || int64(v) != 64000 {
		t.Errorf("compaction.buffer = %v, want 64000", cmp["buffer"])
	}
	if cmp["auto"] != true || cmp["keep"] != "all" {
		t.Errorf("compaction fields not preserved: %#v", cmp)
	}
	if _, exists := cmp["reserved"]; exists {
		t.Error("legacy reserved not cleared on write")
	}

	// Percent buffer form is written as a string.
	if _, err := adapter.Apply(home, targets, map[string]any{"compactionBuffer": "20%"}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(path)
	root = map[string]any{}
	_ = json.Unmarshal(raw, &root)
	cmp, _ = root["compaction"].(map[string]any)
	if cmp["buffer"] != "20%" {
		t.Errorf("compaction.buffer = %v, want 20%%", cmp["buffer"])
	}
	if vals, _ := adapter.Read(home, targets); vals["compactionBuffer"] != "20%" {
		t.Errorf("round-trip percent buffer = %v", vals["compactionBuffer"])
	}

	// Empty buffer removes it but keeps other compaction fields.
	if _, err := adapter.Apply(home, targets, map[string]any{"compactionBuffer": ""}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(path)
	root = map[string]any{}
	_ = json.Unmarshal(raw, &root)
	cmp, _ = root["compaction"].(map[string]any)
	if _, exists := cmp["buffer"]; exists {
		t.Error("compaction.buffer not deleted on empty value")
	}
	if cmp["keep"] != "all" {
		t.Error("unrelated compaction.keep not preserved")
	}
}

func TestDefaultsAgyReadWrite(t *testing.T) {
	home := t.TempDir()
	targets := testTargets(t, home)
	path := targets[AgentAgy]
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	// Unrelated settings keys must survive a round-trip.
	if err := os.WriteFile(path, []byte(`{"customModelsConfig":{"customModels":[]},"theme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, ok := GetDefaultsAdapter(AgentAgy)
	if !ok {
		t.Fatal("agy adapter not registered")
	}
	if len(adapter.Schema()) != 5 {
		t.Fatalf("agy schema = %d fields, want 5", len(adapter.Schema()))
	}

	// Defaults when unset.
	vals, err := adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["agentMode"] != "" || vals["toolPermission"] != "request-review" {
		t.Errorf("defaults = %#v", vals)
	}
	if vals["allowNonWorkspaceAccess"] != false || vals["enableTerminalSandbox"] != false || vals["showThinking"] != false {
		t.Errorf("bool defaults = %#v", vals)
	}

	// Write all five fields.
	if _, err := adapter.Apply(home, targets, map[string]any{
		"agentMode":               "auto",
		"toolPermission":          "proceed-in-sandbox",
		"allowNonWorkspaceAccess": true,
		"enableTerminalSandbox":   true,
		"showThinking":            true,
	}); err != nil {
		t.Fatal(err)
	}
	var root map[string]any
	raw, _ := os.ReadFile(path)
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatal(err)
	}
	if root["agentMode"] != "auto" || root["toolPermission"] != "proceed-in-sandbox" {
		t.Errorf("written strings = %v / %v", root["agentMode"], root["toolPermission"])
	}
	if root["allowNonWorkspaceAccess"] != true || root["enableTerminalSandbox"] != true || root["showThinking"] != true {
		t.Errorf("written bools wrong: %#v", root)
	}
	if root["theme"] != "dark" {
		t.Error("unrelated key theme lost")
	}
	if _, exists := root["customModelsConfig"]; !exists {
		t.Error("unrelated customModelsConfig lost")
	}

	// Round-trip read.
	vals, err = adapter.Read(home, targets)
	if err != nil {
		t.Fatal(err)
	}
	if vals["agentMode"] != "auto" || vals["toolPermission"] != "proceed-in-sandbox" ||
		vals["allowNonWorkspaceAccess"] != true || vals["enableTerminalSandbox"] != true || vals["showThinking"] != true {
		t.Errorf("round-trip = %#v", vals)
	}

	// Invalid enum values and wrong types are rejected.
	if _, err := adapter.Apply(home, targets, map[string]any{"agentMode": "bogus"}); err == nil {
		t.Error("agy accepted invalid agentMode")
	}
	if _, err := adapter.Apply(home, targets, map[string]any{"toolPermission": "bogus"}); err == nil {
		t.Error("agy accepted invalid toolPermission")
	}
	if _, err := adapter.Apply(home, targets, map[string]any{"showThinking": "yes"}); err == nil {
		t.Error("agy accepted non-bool for bool field")
	}

	// Empty agentMode deletes the key (falls back to standard mode).
	if _, err := adapter.Apply(home, targets, map[string]any{"agentMode": ""}); err != nil {
		t.Fatal(err)
	}
	root = map[string]any{}
	raw, _ = os.ReadFile(path)
	_ = json.Unmarshal(raw, &root)
	if _, exists := root["agentMode"]; exists {
		t.Errorf("agentMode not deleted on empty value: %v", root["agentMode"])
	}
}

func TestDefaultsSupportedAgents(t *testing.T) {
	ids := SupportedDefaultsAgents()
	want := map[string]bool{
		AgentCmdc: true, AgentClaude: true, AgentCodex: true,
		AgentOpencode: true, AgentDsh: true, AgentAgy: true,
		AgentAitoolCLI: true, AgentUIAssistant: true,
	}
	for _, id := range ids {
		if !want[id] {
			t.Errorf("unexpected agent %q", id)
		}
		delete(want, id)
	}
	for id := range want {
		t.Errorf("missing agent %q", id)
	}
}

func TestDefaultsUIAssistantAdapterReadOnly(t *testing.T) {
	adapter, ok := GetDefaultsAdapter(AgentUIAssistant)
	if !ok {
		t.Fatal("ui-assistant adapter not registered")
	}
	if adapter.AgentID() != AgentUIAssistant {
		t.Fatalf("AgentID = %q", adapter.AgentID())
	}
	if len(adapter.Schema()) != 0 {
		t.Fatalf("ui-assistant schema must be empty, got %d fields", len(adapter.Schema()))
	}
	if !strings.Contains(adapter.Summary(), "插件托管") {
		t.Fatalf("summary = %q, want plugin-managed hint", adapter.Summary())
	}
	paths := adapter.TargetPaths(t.TempDir(), nil)
	if len(paths) != 1 || paths[0] != PluginTargetUIAssistant {
		t.Fatalf("TargetPaths = %v, want [%s]", paths, PluginTargetUIAssistant)
	}

	// Without a configured host gateway Read degrades to an empty snapshot.
	t.Setenv("LWT_HOST_INTERNAL_URL", "")
	t.Setenv("LWT_HOST_INTERNAL_PORT", "")
	t.Setenv("LWT_INTERNAL_SECRET", "")
	vals, err := adapter.Read(t.TempDir(), nil)
	if err != nil {
		t.Fatalf("Read without gateway: %v", err)
	}
	if len(vals) != 0 {
		t.Fatalf("Read without gateway = %v, want empty", vals)
	}

	// Apply is always rejected: ui-assistant is configured via Provider/MCP APIs.
	if _, err := adapter.Apply(t.TempDir(), nil, map[string]any{"model": "synthetic-model"}); err == nil {
		t.Fatal("Apply unexpectedly succeeded for read-only ui-assistant adapter")
	}
}

func TestDefaultsUIAssistantAdapterReadsGatewayStatus(t *testing.T) {
	const secret = "synthetic-internal-secret-for-tests"
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-LWT-Internal-Secret") != secret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var envelope struct {
			PluginID     string `json:"pluginId"`
			ActionOrPath string `json:"actionOrPath"`
		}
		_ = json.NewDecoder(r.Body).Decode(&envelope)
		if envelope.PluginID != "ui-assistant" || envelope.ActionOrPath != "api/internal/integration/status" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		output := `{"ok":true,"plugin":"ui-assistant","version":"1.2.3","model":{"provider":"openai-compatible","baseUrl":"https://example.com/v1","model":"synthetic-model","contextWindow":128000,"hasKey":true},"mcp":{"serverCount":2,"toolCount":5}}`
		_ = json.NewEncoder(w).Encode(map[string]any{
			"success": true, "statusCode": http.StatusOK, "output": output,
		})
	}))
	defer host.Close()
	t.Setenv("LWT_HOST_INTERNAL_URL", host.URL)
	t.Setenv("LWT_INTERNAL_SECRET", secret)

	adapter, ok := GetDefaultsAdapter(AgentUIAssistant)
	if !ok {
		t.Fatal("ui-assistant adapter not registered")
	}
	vals, err := adapter.Read(t.TempDir(), nil)
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if vals["plugin"] != "ui-assistant" || vals["version"] != "1.2.3" {
		t.Fatalf("unexpected plugin metadata: %v", vals)
	}
	if vals["provider"] != "openai-compatible" || vals["model"] != "synthetic-model" ||
		vals["baseUrl"] != "https://example.com/v1" || vals["hasKey"] != true {
		t.Fatalf("unexpected model values: %v", vals)
	}
	if vals["contextWindow"] != 128000 || vals["mcpServerCount"] != 2 || vals["mcpToolCount"] != 5 {
		t.Fatalf("unexpected numeric values: %v", vals)
	}
}
