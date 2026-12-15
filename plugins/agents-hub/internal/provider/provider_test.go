package provider

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func baseProfile() Profile {
	return Profile{
		ID: "test-gw", Label: "Test Gateway", Kind: "anthropic",
		BaseURL: "https://example.com/v1", Model: "stable-code-latest",
		Agents: []string{"claude", "codex", "opencode"},
	}
}

func TestNormalizeRejectsBadID(t *testing.T) {
	cases := []string{"", "has space", "slash/es", "dot.dot"}
	for _, id := range cases {
		p := baseProfile()
		p.ID = id
		if _, err := Normalize(p); err == nil {
			t.Errorf("id %q accepted, want error", id)
		}
	}
}

func TestNormalizeRequiresScheme(t *testing.T) {
	p := baseProfile()
	p.BaseURL = "example.com/v1"
	if _, err := Normalize(p); err == nil {
		t.Fatal("scheme-less URL accepted")
	}
}

func TestNormalizeKeepsDraftAndDefaultsKind(t *testing.T) {
	p := Profile{ID: "gw", BaseURL: "https://example.com", Model: "m"}
	got, err := Normalize(p)
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if got.Kind != "anthropic" {
		t.Errorf("kind = %q, want anthropic", got.Kind)
	}
	if got.Agents == nil || len(got.Agents) != 0 {
		t.Errorf("agents = %#v, want an empty array", got.Agents)
	}
}

func TestNormalizeRejectsMultipleTargets(t *testing.T) {
	if _, err := Normalize(baseProfile()); err == nil {
		t.Fatal("multiple targets accepted")
	}
}

func TestRenderCmdcDirect(t *testing.T) {
	p := baseProfile()
	p.Kind = "openai-responses"
	p.KeyEnv = "TEST_GATEWAY_KEY"
	out, err := Render("cmdc", p, "", []byte(`{"provider":{"manual":{"baseURL":"https://example.com"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{`"manual"`, `"openai-responses"`, `"$TEST_GATEWAY_KEY"`, p.Model} {
		if !strings.Contains(string(out), expected) {
			t.Errorf("missing %q in %s", expected, out)
		}
	}
}

func TestNormalizeRejectsUnknownAgent(t *testing.T) {
	p := baseProfile()
	p.Agents = []string{"nope"}
	if _, err := Normalize(p); err == nil {
		t.Fatal("unknown agent accepted")
	}
}

// Claude merges into the env block and keeps unrelated keys.
func TestRenderClaudePreservesOtherKeys(t *testing.T) {
	existing := []byte(`{"model":"sonnet","env":{"KEEP":"yes","ANTHROPIC_API_KEY":"old"}}`)
	out, err := Render("claude", baseProfile(), "sk-test-key", existing)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	var root map[string]any
	if err := json.Unmarshal(out, &root); err != nil {
		t.Fatalf("output is not JSON: %v", err)
	}
	if root["model"] != "sonnet" {
		t.Error("unrelated top-level key lost")
	}
	env, _ := root["env"].(map[string]any)
	if env["KEEP"] != "yes" {
		t.Error("unrelated env key lost")
	}
	if env["ANTHROPIC_BASE_URL"] != "https://example.com" {
		t.Errorf("base url = %v, want https://example.com (the CLI appends /v1)", env["ANTHROPIC_BASE_URL"])
	}
	if env["ANTHROPIC_AUTH_TOKEN"] != "sk-test-key" {
		t.Error("token not written")
	}
	if _, has := env["ANTHROPIC_API_KEY"]; has {
		t.Error("stale API key not removed")
	}
	if env["CLAUDE_CODE_SUBAGENT_MODEL"] != "stable-code-latest" {
		t.Error("subagent model not set")
	}
}

// Codex appends or replaces one TOML table and leaves the rest byte-identical.
func TestRenderCodexUpsertsTable(t *testing.T) {
	existing := []byte("model = \"gpt\"\n\n[other]\nkey = 1\n")
	out, err := Render("codex", baseProfile(), "sk-test-key", existing)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	text := string(out)
	if !strings.Contains(text, "model = \"gpt\"") {
		t.Error("unrelated top-level key lost")
	}
	if !strings.Contains(text, "[other]") {
		t.Error("unrelated table lost")
	}
	if !strings.Contains(text, "[model_providers.test-gw]") {
		t.Fatalf("provider table missing:\n%s", text)
	}
	if strings.Count(text, "[model_providers.test-gw]") != 1 {
		t.Error("provider table duplicated")
	}
}

func TestRenderCodexReplacesExistingTable(t *testing.T) {
	existing := []byte("[model_providers.test-gw]\nname = \"stale\"\n\n[auth]\nx = 1\n")
	out, err := Render("codex", baseProfile(), "", existing)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	text := string(out)
	if strings.Contains(text, "stale") {
		t.Errorf("stale table content survived:\n%s", text)
	}
	if !strings.Contains(text, "[auth]") {
		t.Error("following table lost")
	}
	if strings.Count(text, "[model_providers.test-gw]") != 1 {
		t.Error("table duplicated")
	}
}

// OpenCode merges into provider.<id> and keeps $schema and other providers.
func TestRenderOpenCodeMerges(t *testing.T) {
	existing := []byte(`{"$schema":"https://opencode.ai/config.json","provider":{"other":{"npm":"x"}}}`)
	out, err := Render("opencode", baseProfile(), "sk-test-key", existing)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	var root map[string]any
	if err := json.Unmarshal(out, &root); err != nil {
		t.Fatalf("output is not JSON: %v", err)
	}
	if root["$schema"] == nil {
		t.Error("$schema lost")
	}
	providers, _ := root["provider"].(map[string]any)
	if _, ok := providers["other"]; !ok {
		t.Error("other provider lost")
	}
	entry, _ := providers["test-gw"].(map[string]any)
	if entry["npm"] != "@ai-sdk/anthropic" {
		t.Errorf("npm = %v", entry["npm"])
	}
	options, _ := entry["options"].(map[string]any)
	if options["baseURL"] != "https://example.com/v1" || options["apiKey"] != "sk-test-key" {
		t.Errorf("options = %v", options)
	}
}

// An empty key must not erase a previously written key.
func TestRenderEmptyKeyOmitsField(t *testing.T) {
	out, err := Render("claude", baseProfile(), "", nil)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if strings.Contains(string(out), "ANTHROPIC_AUTH_TOKEN") {
		t.Error("empty key produced a token field")
	}
}

func TestRenderRejectsUnknownAgent(t *testing.T) {
	if _, err := Render("nope", baseProfile(), "k", nil); err == nil {
		t.Fatal("unknown agent accepted")
	}
}

func TestStripJSONComments(t *testing.T) {
	input := "{\n// comment\n\"a\":1\n}\n"
	if strings.Contains(stripJSONComments(input), "comment") {
		t.Error("comment not stripped")
	}
}

// A gateway model id is unknown to the CLI, so the window has to be declared
// explicitly; without it the request is rejected before it leaves the client.
func TestRenderClaudeDeclaresContextWindow(t *testing.T) {
	p := baseProfile()
	p.ContextWindow = 1000000
	out, err := Render("claude", p, "sk-test-key", nil)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	var root map[string]any
	if err := json.Unmarshal(out, &root); err != nil {
		t.Fatal(err)
	}
	env, _ := root["env"].(map[string]any)
	if env["CLAUDE_CODE_CONTEXT_WINDOW"] != "1000000" {
		t.Errorf("context window = %v", env["CLAUDE_CODE_CONTEXT_WINDOW"])
	}
	if env["ANTHROPIC_MODEL"] != "stable-code-latest" {
		t.Errorf("explicit model id missing: %v", env["ANTHROPIC_MODEL"])
	}
}

func TestRenderClaudeOmitsWindowWhenUnset(t *testing.T) {
	out, err := Render("claude", baseProfile(), "", nil)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if strings.Contains(string(out), "CLAUDE_CODE_CONTEXT_WINDOW") {
		t.Error("context window written despite being unset")
	}
}

// Claude Code appends /v1/messages, so a /v1 suffix on the base would double it.
func TestRenderClaudeStripsAPIVersion(t *testing.T) {
	for _, base := range []string{"https://example.com/v1", "https://example.com/v1/", "https://example.com"} {
		p := baseProfile()
		p.BaseURL = base
		out, err := Render("claude", p, "", nil)
		if err != nil {
			t.Fatalf("render %s: %v", base, err)
		}
		var root map[string]any
		if err := json.Unmarshal(out, &root); err != nil {
			t.Fatal(err)
		}
		env, _ := root["env"].(map[string]any)
		if env["ANTHROPIC_BASE_URL"] != "https://example.com" {
			t.Errorf("base %q → %v, want https://example.com", base, env["ANTHROPIC_BASE_URL"])
		}
	}
}

// Codex and OpenCode build their own paths from the configured base and need the
// version segment intact.
func TestRenderCodexKeepsVersionSegment(t *testing.T) {
	p := baseProfile()
	p.BaseURL = "https://example.com/v1"
	out, err := Render("codex", p, "", nil)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if !strings.Contains(string(out), `base_url = "https://example.com"`) {
		t.Errorf("codex base_url should drop the trailing /v1 for responses API:\n%s", out)
	}
}

func TestRenderOpenCodeKeepsVersionSegment(t *testing.T) {
	p := baseProfile()
	p.BaseURL = "https://example.com/v1"
	out, err := Render("opencode", p, "", nil)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if !strings.Contains(string(out), `"baseURL": "https://example.com/v1"`) {
		t.Errorf("opencode baseURL must keep /v1:\n%s", out)
	}
}

// dsh merges into config.json and never carries the key in that file.
func TestRenderDshMergesAndOmitsKey(t *testing.T) {
	existing := []byte(`{"workspacesRoot":"/data/lwt/works","trustedHosts":"example.com:5270"}`)
	out, err := Render(AgentDsh, baseProfile(), "sk-test-key", existing)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	var root map[string]any
	if err := json.Unmarshal(out, &root); err != nil {
		t.Fatalf("output is not JSON: %v", err)
	}
	if root["workspacesRoot"] != "/data/lwt/works" {
		t.Error("unrelated key lost")
	}
	if root["trustedHosts"] != "example.com:5270" {
		t.Error("trustedHosts lost")
	}
	if root["deepseekBaseUrl"] != "https://example.com" {
		t.Errorf("base url = %v, want https://example.com for an anthropic profile", root["deepseekBaseUrl"])
	}
	if root["defaultModel"] != "stable-code-latest" {
		t.Errorf("defaultModel = %v", root["defaultModel"])
	}
	if root["modelProtocol"] != "anthropic" {
		t.Errorf("modelProtocol = %v", root["modelProtocol"])
	}
	if strings.Contains(string(out), "sk-test-key") {
		t.Error("api key written into config.json")
	}
}

// An OpenAI-kind profile keeps the /v1 suffix its client appends itself.
func TestRenderDshOpenAIKindKeepsVersion(t *testing.T) {
	p := baseProfile()
	p.Kind = "openai"
	out, err := Render(AgentDsh, p, "", nil)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	var root map[string]any
	if err := json.Unmarshal(out, &root); err != nil {
		t.Fatal(err)
	}
	if root["deepseekBaseUrl"] != "https://example.com/v1" {
		t.Errorf("base url = %v, want the /v1 suffix kept", root["deepseekBaseUrl"])
	}
	if root["modelProtocol"] != "openai" {
		t.Errorf("modelProtocol = %v", root["modelProtocol"])
	}
}

func TestRenderDshRejectsInvalidJSON(t *testing.T) {
	if _, err := Render(AgentDsh, baseProfile(), "", []byte("{bad")); err == nil {
		t.Fatal("invalid config.json accepted")
	}
}

// The key lands in secrets.json, which also holds unrelated secrets.
func TestWriteDshSecretMergesAndKeepsOtherKeys(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "config.json")
	secretPath := filepath.Join(dir, "secrets.json")
	if err := os.WriteFile(secretPath, []byte(`{"bridgeToken":"keep-me"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := WriteDshSecret(configPath, "sk-test-key"); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	raw, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("secrets.json is not JSON: %v", err)
	}
	if doc["bridgeToken"] != "keep-me" {
		t.Error("bridgeToken lost")
	}
	if doc["deepseekApiKey"] != "sk-test-key" {
		t.Errorf("deepseekApiKey = %v", doc["deepseekApiKey"])
	}
	info, err := os.Stat(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	// Windows has no POSIX permission bits; os.Chmod there only toggles the
	// read-only attribute and the reported mode stays 0666.
	if runtime.GOOS != "windows" {
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Errorf("mode = %o, want 600", perm)
		}
	}
}

func TestWriteDshSecretCreatesFile(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "nested", "config.json")
	if err := WriteDshSecret(configPath, "sk-test-key"); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "nested", "secrets.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "sk-test-key") {
		t.Errorf("key not written:\n%s", raw)
	}
}
