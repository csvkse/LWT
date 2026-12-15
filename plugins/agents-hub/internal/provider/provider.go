// Package provider keeps named model endpoints and renders them into each
// coding agent's own configuration file.
//
// Agent configuration formats are handled by the target-specific renderers:
//
//	Claude Code  ~/.claude/settings.json   env.ANTHROPIC_BASE_URL / AUTH_TOKEN / model
//	Codex        ~/.codex/config.toml     [model_providers.<id>] base_url / wire_api
//	OpenCode     ~/.config/opencode/opencode.json  provider.<id>.{npm,options,models}
//	Command Code ~/.commandcode/providers.json   provider.<id> with a key reference
//	DSH          config.json plus a sibling secrets.json
//
// Only the non-secret half (base URL, model names, provider id) lives in
// settings.json; the API key goes to secrets.json and is written into the target
// file only when the caller applies a profile. Reports never echo the key.
package provider

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Profile is a named OpenAI/Anthropic-compatible endpoint.
type Profile struct {
	// ID is the provider key written into agent configs (letters, digits, -, _).
	ID string `json:"id"`
	// Label is a display name for the console.
	Label string `json:"label"`
	// Kind selects the protocol family: "anthropic" or "openai".
	Kind string `json:"kind"`
	// BaseURL is the endpoint root, for example https://api.example.com/v1.
	BaseURL string `json:"baseUrl"`
	// Model is the default model id sent to the endpoint.
	Model string `json:"model"`
	// SmallModel is used for cheap/background calls where the agent supports it.
	SmallModel string `json:"smallModel,omitempty"`
	// ContextWindow is the token window to declare for a gateway model id the
	// CLI does not recognise. Zero leaves the CLI default in place.
	ContextWindow int `json:"contextWindow,omitempty"`
	// Agents lists which agents this profile is rendered into.
	Agents []string `json:"agents"`
	KeyEnv string   `json:"keyEnv,omitempty"`
	Type   string   `json:"type,omitempty"`
}

// Agent ids the renderer supports.
const (
	AgentClaude   = "claude"
	AgentCodex    = "codex"
	AgentOpencode = "opencode"
	AgentCmdc     = "cmdc"
	// AgentDsh is the DeepSeek workbench plugin. Unlike the three CLIs above it
	// keeps its own config.json under the plugin volume, and the API key lives in
	// a separate secrets.json next to it.
	AgentDsh = "dsh"
)

// TargetSet maps an agent id to the config file a profile is rendered into.
//
// The paths are not global constants: each agent may be launched with its own
// home or config directory. CloudCLI in particular sets CLAUDE_CONFIG_DIR to a
// path inside its data volume, so a profile written to ~/.claude would never be
// read by the agent CloudCLI actually runs. The caller resolves the real
// location and passes it in.
type TargetSet map[string]string

// DefaultTargets is the layout for an agent started with the default HOME.
func DefaultTargets(home string) TargetSet {
	if home == "" {
		home = "/root"
	}
	// dsh reads its config from the plugin data volume, which the platform
	// projects as LWT_VOLUME_DSH. Without it the agent falls back to a per-home
	// directory, which is what a bare development run or the unit tests use.
	dsh := filepath.Join(home, ".dsh", "config.json")
	if volume := strings.TrimSpace(os.Getenv("LWT_VOLUME_DSH")); volume != "" {
		dsh = filepath.Join(volume, "config.json")
	}
	return TargetSet{
		AgentClaude:   filepath.Join(home, ".claude", "settings.json"),
		AgentCodex:    filepath.Join(home, ".codex", "config.toml"),
		AgentOpencode: filepath.Join(home, ".config", "opencode", "opencode.json"),
		AgentCmdc:     filepath.Join(home, ".commandcode", "providers.json"),
		AgentDsh:      dsh,
	}
}

// Targets is kept for callers that only need the default layout.
var Targets = DefaultTargets("/root")

// SupportedAgents returns the agent ids in a stable order.
func SupportedAgents() []string {
	out := make([]string, 0, len(DefaultTargets("/root")))
	for agent := range DefaultTargets("/root") {
		out = append(out, agent)
	}
	sort.Strings(out)
	return out
}

// Normalize validates a profile and fills defaults. It returns a user-facing
// error rather than panicking so the HTTP layer can answer 400.
var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func Normalize(p Profile) (Profile, error) {
	p.ID = strings.TrimSpace(p.ID)
	p.Label = strings.TrimSpace(p.Label)
	p.Kind = strings.ToLower(strings.TrimSpace(p.Kind))
	p.BaseURL = strings.TrimRight(strings.TrimSpace(p.BaseURL), "/")
	p.Model = strings.TrimSpace(p.Model)
	p.SmallModel = strings.TrimSpace(p.SmallModel)
	p.KeyEnv = strings.TrimSpace(p.KeyEnv)
	if p.Type == "" {
		p.Type = "custom"
	}
	if p.Type != "custom" && p.Type != "official_api_key" {
		return p, fmt.Errorf("unsupported profile type")
	}
	if p.KeyEnv != "" && !envName.MatchString(p.KeyEnv) {
		return p, fmt.Errorf("keyEnv must be an environment variable name")
	}
	if strings.EqualFold(p.KeyEnv, "COMMAND_CODE_API_KEY") {
		return p, fmt.Errorf("COMMAND_CODE_API_KEY is reserved for official Command Code authentication")
	}

	if p.ID == "" {
		return p, fmt.Errorf("id is required")
	}
	for _, r := range p.ID {
		if !(r == '-' || r == '_' || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')) {
			return p, fmt.Errorf("id may only contain letters, digits, '-' and '_': %q", p.ID)
		}
	}
	if p.Label == "" {
		p.Label = p.ID
	}
	switch p.Kind {
	case "":
		p.Kind = "anthropic"
	case "anthropic", "openai", "openai-responses":
	default:
		return p, fmt.Errorf("unsupported protocol")
	}
	if p.Type == "official_api_key" {
		if p.BaseURL != "" || p.KeyEnv != "" {
			return p, fmt.Errorf("official API keys do not accept a custom endpoint or key reference")
		}
	} else if !strings.HasPrefix(p.BaseURL, "http://") && !strings.HasPrefix(p.BaseURL, "https://") {
		return p, fmt.Errorf("baseUrl must start with http:// or https://")
	}
	if p.Type == "custom" && p.Model == "" {
		return p, fmt.Errorf("model is required")
	}
	seen := map[string]struct{}{}
	agents := make([]string, 0, len(p.Agents))
	for _, agent := range p.Agents {
		agent = strings.ToLower(strings.TrimSpace(agent))
		if _, ok := DefaultTargets("/root")[agent]; !ok {
			return p, fmt.Errorf("unsupported agent %q", agent)
		}
		if _, dup := seen[agent]; dup {
			continue
		}
		seen[agent] = struct{}{}
		agents = append(agents, agent)
	}
	sort.Strings(agents)
	if len(agents) > 1 {
		return p, fmt.Errorf("a provider can target only one agent")
	}
	if len(agents) == 1 && agents[0] != AgentCmdc && (p.Kind == "openai-responses" || p.KeyEnv != "") {
		return p, fmt.Errorf("this protocol or key reference requires cmdc")
	}
	p.Agents = agents
	return p, nil
}

// Render produces the file content a profile writes for one agent.
//
// Rendering is deliberately additive: an existing file is merged so unrelated
// keys the operator set by hand survive. `existing` is the current file content
// (empty when the file does not exist).
func Render(agent string, profile Profile, apiKey string, existing []byte) ([]byte, error) {
	switch agent {
	case "claude":
		return renderClaude(profile, apiKey, existing)
	case "codex":
		return renderCodex(profile, apiKey, existing)
	case "opencode":
		return renderOpenCode(profile, apiKey, existing)
	case AgentDsh:
		return renderDsh(profile, apiKey, existing)
	case AgentCmdc:
		return renderCmdc(profile, apiKey, existing)
	default:
		return nil, fmt.Errorf("unsupported agent %q", agent)
	}
}

func renderCmdc(p Profile, apiKey string, existing []byte) ([]byte, error) {
	if apiKey != "" && p.KeyEnv == "" {
		return nil, fmt.Errorf("cmdc requires an environment variable reference for gateway keys")
	}
	root := map[string]any{}
	if len(existing) > 0 {
		if err := json.Unmarshal(existing, &root); err != nil || root == nil {
			return nil, fmt.Errorf("existing providers.json must be a JSON object")
		}
	}
	providers := map[string]any{}
	if current, exists := root["provider"]; exists {
		var ok bool
		providers, ok = current.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("existing providers.json has an invalid provider map")
		}
	}
	entry := map[string]any{}
	if current, exists := providers[p.ID]; exists {
		var ok bool
		entry, ok = current.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("existing cmdc provider entry is invalid")
		}
	}
	wire := "openai-completions"
	if p.Kind == "anthropic" {
		wire = "anthropic-messages"
	} else if p.Kind == "openai-responses" {
		wire = p.Kind
	}
	entry["name"], entry["api"], entry["baseURL"] = p.Label, wire, p.BaseURL
	entry["apiKey"] = false
	if p.KeyEnv != "" {
		entry["apiKey"] = "$" + p.KeyEnv
	}
	models, _ := entry["models"].(map[string]any)
	if models == nil {
		models = map[string]any{}
	}
	model, _ := models[p.Model].(map[string]any)
	if model == nil {
		model = map[string]any{}
	}
	model["api"] = wire
	if p.ContextWindow > 0 {
		model["contextWindow"] = p.ContextWindow
	}
	models[p.Model] = model
	entry["models"] = models
	providers[p.ID] = entry
	root["provider"] = providers
	return marshalIndent(root)
}

func RenderCmdcAuth(apiKey string) ([]byte, error) {
	if apiKey == "" {
		return nil, fmt.Errorf("an official API key is required")
	}
	return marshalIndent(map[string]string{"apiKey": apiKey})
}

func HasCmdcProvider(content []byte, id string) bool {
	var config struct {
		Provider map[string]json.RawMessage `json:"provider"`
	}
	if json.Unmarshal(content, &config) != nil {
		return false
	}
	_, exists := config.Provider[id]
	return exists
}

// renderClaude merges into settings.json's env block.
func renderClaude(p Profile, apiKey string, existing []byte) ([]byte, error) {
	root := map[string]any{}
	if len(existing) > 0 {
		if err := json.Unmarshal(existing, &root); err != nil {
			return nil, fmt.Errorf("existing settings.json is not valid JSON: %w", err)
		}
	}
	env, _ := root["env"].(map[string]any)
	if env == nil {
		env = map[string]any{}
	}
	// Claude Code appends /v1/messages itself, so a base URL that already ends
	// in /v1 would become /v1/v1/messages. The gateway root is what it expects.
	env["ANTHROPIC_BASE_URL"] = stripAPIVersion(p.BaseURL)
	if apiKey != "" {
		// The CLI reads either token or key; the token form matches the
		// Anthropic-compatible gateways this profile targets.
		env["ANTHROPIC_AUTH_TOKEN"] = apiKey
		delete(env, "ANTHROPIC_API_KEY")
	}
	// The model overrides make the endpoint's model apply to every tier so a
	// mismatch between alias and served model cannot silently fall back.
	//
	// ANTHROPIC_MODEL is the authoritative value: the CLI appends a context
	// suffix (for example "[1m]") to the tier variables when it negotiates a
	// large window, and a gateway that only serves the bare name then rejects
	// it. Setting the bare id here keeps the request exact.
	env["ANTHROPIC_MODEL"] = p.Model
	for _, key := range []string{
		"ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL",
	} {
		env[key] = p.Model
	}
	if p.SmallModel != "" {
		env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = p.SmallModel
		env["ANTHROPIC_DEFAULT_SONNET_MODEL"] = p.SmallModel
	}
	env["CLAUDE_CODE_SUBAGENT_MODEL"] = p.Model
	// A gateway model id is unknown to the CLI, so it assumes a window and then
	// rejects the request. Naming the window explicitly is what makes a custom
	// model id usable at all.
	if p.ContextWindow > 0 {
		env["CLAUDE_CODE_CONTEXT_WINDOW"] = fmt.Sprintf("%d", p.ContextWindow)
	}
	root["env"] = env
	return marshalIndent(root)
}

// renderCodex adds a [model_providers.<id>] block to config.toml.
//
// TOML is edited textually rather than with a library: the file mixes tables the
// operator owns with the one we add, and a full parse/rewrite would reorder and
// reformat their content.
func renderCodex(p Profile, apiKey string, existing []byte) ([]byte, error) {
	wire := "responses"
	if p.Kind == "anthropic" {
		// Codex speaks OpenAI wire formats only; an Anthropic endpoint is
		// reachable through its OpenAI-compatible surface if the gateway
		// offers one, otherwise this profile is not usable from Codex.
		wire = "chat"
	}
	block := strings.Builder{}
	block.WriteString(fmt.Sprintf("[model_providers.%s]\n", p.ID))
	block.WriteString(fmt.Sprintf("name = %q\n", p.Label))
	block.WriteString(fmt.Sprintf("base_url = %q\n", strings.TrimSuffix(p.BaseURL, "/v1")))
	block.WriteString(fmt.Sprintf("wire_api = %q\n", wire))
	if apiKey != "" {
		block.WriteString(fmt.Sprintf("env_key = %q\n", "OPENAI_API_KEY"))
	}
	return upsertTomlTable(existing, "model_providers."+p.ID, block.String())
}

// renderOpenCode adds a provider entry to opencode.json.
func renderOpenCode(p Profile, apiKey string, existing []byte) ([]byte, error) {
	root := map[string]any{}
	if len(existing) > 0 {
		trimmed := strings.TrimSpace(string(existing))
		if trimmed != "" {
			// opencode.json allows // comments in some setups; strip whole-line
			// comments before parsing so a commented file still merges.
			cleaned := stripJSONComments(trimmed)
			if err := json.Unmarshal([]byte(cleaned), &root); err != nil {
				return nil, fmt.Errorf("existing opencode.json is not valid JSON: %w", err)
			}
		}
	}
	providers, _ := root["provider"].(map[string]any)
	if providers == nil {
		providers = map[string]any{}
	}
	entry, _ := providers[p.ID].(map[string]any)
	if entry == nil {
		entry = map[string]any{}
	}
	if p.Kind == "anthropic" {
		entry["npm"] = "@ai-sdk/anthropic"
	} else {
		entry["npm"] = "@ai-sdk/openai-compatible"
	}
	options, _ := entry["options"].(map[string]any)
	if options == nil {
		options = map[string]any{}
	}
	options["baseURL"] = p.BaseURL
	if apiKey != "" {
		options["apiKey"] = apiKey
	}
	entry["options"] = options

	models, _ := entry["models"].(map[string]any)
	if models == nil {
		models = map[string]any{}
	}
	model, _ := models[p.Model].(map[string]any)
	if model == nil {
		model = map[string]any{}
	}
	model["name"] = p.Model
	models[p.Model] = model
	entry["models"] = models

	providers[p.ID] = entry
	root["provider"] = providers
	if _, ok := root["$schema"]; !ok {
		root["$schema"] = "https://opencode.ai/config.json"
	}
	return marshalIndent(root)
}

// renderDsh merges the provider endpoint into dsh's config.json.
//
// dsh keeps the secret in a sibling secrets.json, so the key never appears here.
// Only three keys matter: the endpoint root, the default model, and the wire
// protocol the endpoint speaks. dsh derives its route from modelProtocol, so a
// mismatch between the URL and the protocol is what makes a gateway unusable.
func renderDsh(p Profile, _ string, existing []byte) ([]byte, error) {
	root := map[string]any{}
	if len(existing) > 0 {
		if err := json.Unmarshal(existing, &root); err != nil {
			return nil, fmt.Errorf("existing dsh config.json is not valid JSON: %w", err)
		}
	}
	base := p.BaseURL
	if p.Kind == "anthropic" {
		// The Anthropic Messages route appends /v1 itself, so a base that already
		// carries it would become /v1/v1 and be rejected.
		base = stripAPIVersion(p.BaseURL)
	}
	root["deepseekBaseUrl"] = base
	root["defaultModel"] = p.Model
	root["modelProtocol"] = p.Kind
	return marshalIndent(root)
}

// WriteDshSecret stores the provider key in dsh's secrets.json.
//
// The file holds other secrets too (bridgeToken), so the write merges rather
// than replaces; a replace would silently log the workbench out.
func WriteDshSecret(configPath, apiKey string) error {
	dir := filepath.Dir(configPath)
	secretPath := filepath.Join(dir, "secrets.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(secretPath); err == nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			return fmt.Errorf("existing dsh secrets.json is not valid JSON: %w", err)
		}
	}
	doc["deepseekApiKey"] = apiKey
	data, err := marshalIndent(doc)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".dsh-secrets-*.tmp")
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
	return os.Rename(name, secretPath)
}

// stripAPIVersion removes a trailing /v1 so an endpoint root can be pasted with
// or without it. Agents append their own version segment.
func stripAPIVersion(base string) string {
	trimmed := strings.TrimRight(base, "/")
	return strings.TrimSuffix(trimmed, "/v1")
}

func marshalIndent(value any) ([]byte, error) {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(raw, '\n'), nil
}

// stripJSONComments removes whole-line // comments, which opencode.json accepts.
func stripJSONComments(input string) string {
	lines := strings.Split(input, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

// upsertTomlTable replaces an existing `[table]` block or appends it.
func upsertTomlTable(existing []byte, table, block string) ([]byte, error) {
	header := "[" + table + "]"
	text := string(existing)
	lines := strings.Split(text, "\n")

	start := -1
	for i, line := range lines {
		if strings.TrimSpace(line) == header {
			start = i
			break
		}
	}
	if start < 0 {
		// Append, keeping a blank line between sections.
		if text != "" && !strings.HasSuffix(text, "\n") {
			text += "\n"
		}
		if text != "" {
			text += "\n"
		}
		return []byte(text + block), nil
	}

	// Find the end of the table: the next line starting with '[' that is not
	// indented, or EOF.
	end := len(lines)
	for i := start + 1; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if strings.HasPrefix(trimmed, "[") && !strings.HasPrefix(trimmed, "[[") {
			end = i
			break
		}
	}

	replacement := strings.Split(strings.TrimRight(block, "\n"), "\n")
	merged := append([]string{}, lines[:start]...)
	merged = append(merged, replacement...)
	trailing := lines[end:]
	if len(trailing) > 0 {
		// Keep one blank separator before the next section.
		merged = append(merged, "")
	}
	merged = append(merged, trailing...)
	return []byte(strings.Join(merged, "\n")), nil
}

// ReadTarget returns the current content of an agent's config file.
func ReadTarget(targets TargetSet, agent string) ([]byte, string, error) {
	path, ok := targets[agent]
	if !ok {
		return nil, "", fmt.Errorf("unsupported agent %q", agent)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, path, nil
		}
		return nil, path, err
	}
	return raw, path, nil
}

// WriteTarget replaces the file atomically, creating parent directories.
func WriteTarget(targets TargetSet, agent string, content []byte) (string, error) {
	path, ok := targets[agent]
	if !ok {
		return "", fmt.Errorf("unsupported agent %q", agent)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(dir, ".provider-*.tmp")
	if err != nil {
		return "", err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(content); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Chmod(name, 0o600); err != nil {
		return "", err
	}
	return path, os.Rename(name, path)
}

// EnsureClaudeOnboarding marks hasCompletedOnboarding=true in the sibling
// .claude.json next to settings.json so Claude Code skips its interactive
// OAuth login prompt when a third-party gateway token is configured.
func EnsureClaudeOnboarding(settingsPath string) error {
	dir := filepath.Dir(settingsPath)
	claudeJSON := filepath.Join(dir, ".claude.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(claudeJSON); err == nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			// Do not clobber a corrupted or non-object file.
			return err
		}
	}
	if done, ok := doc["hasCompletedOnboarding"].(bool); ok && done {
		return nil
	}
	doc["hasCompletedOnboarding"] = true
	data, err := marshalIndent(doc)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".claude-onboarding-*.tmp")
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
	return os.Rename(name, claudeJSON)
}
