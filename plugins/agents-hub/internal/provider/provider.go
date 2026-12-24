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
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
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
	AgentAgy = "agy"
	// AgentAitoolCLI is the AITool Native AOT CLI installed as a full runtime
	// package by Agents Hub. Its config file only carries non-secret endpoint and
	// default-model pointers; model credentials stay in the AITool ServiceHost or
	// environment variables.
	AgentAitoolCLI = "aitoolcli"
	// AgentUIAssistant is the LWT ui-assistant plugin. Its model and MCP
	// configuration is owned by the plugin and reached through the host
	// interop gateway instead of a local config file.
	AgentUIAssistant = "ui-assistant"
	// PluginTargetUIAssistant is the virtual target label shown in the console
	// for the ui-assistant plugin.
	PluginTargetUIAssistant = "plugin:ui-assistant"
)

// ErrPluginAgent reports that a profile targets an externally managed plugin
// and therefore cannot be rendered into local files.
var ErrPluginAgent = errors.New("agent is managed by an external plugin")

// IsPluginAgent reports whether the agent is a plugin-backed target rather
// than a local CLI/config file.
func IsPluginAgent(agent string) bool {
	return agent == AgentUIAssistant
}

// PluginTarget returns the virtual target label for a plugin agent.
func PluginTarget(agent string) (string, bool) {
	if agent == AgentUIAssistant {
		return PluginTargetUIAssistant, true
	}
	return "", false
}

// PluginAgents returns the plugin-backed agent ids in stable order.
func PluginAgents() []string { return []string{AgentUIAssistant} }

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
	aitool := filepath.Join(home, ".aitool", "context.json")
	if volume := strings.TrimSpace(os.Getenv("LWT_VOLUME_AITOOLCLI")); volume != "" {
		aitool = filepath.Join(volume, "home", ".aitool", "context.json")
	}
	return TargetSet{
		AgentClaude:    filepath.Join(home, ".claude", "settings.json"),
		AgentCodex:     filepath.Join(home, ".codex", "config.toml"),
		AgentOpencode:  filepath.Join(home, ".config", "opencode", "opencode.json"),
		AgentCmdc:      filepath.Join(home, ".commandcode", "providers.json"),
		AgentDsh:       dsh,
		AgentAgy:       filepath.Join(home, ".gemini", "antigravity-cli", "settings.json"),
		AgentAitoolCLI: aitool,
	}
}

// Targets is kept for callers that only need the default layout.
var Targets = DefaultTargets("/root")

// SupportedAgents returns the agent ids in a stable order, including
// plugin-backed agents that are managed through an interop adapter.
func SupportedAgents() []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(DefaultTargets("/root"))+len(PluginAgents()))
	for agent := range DefaultTargets("/root") {
		if !seen[agent] {
			seen[agent] = true
			out = append(out, agent)
		}
	}
	for _, agent := range PluginAgents() {
		if !seen[agent] {
			seen[agent] = true
			out = append(out, agent)
		}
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
	fileTargets := DefaultTargets("/root")
	agents := make([]string, 0, len(p.Agents))
	for _, agent := range p.Agents {
		agent = strings.ToLower(strings.TrimSpace(agent))
		_, isFile := fileTargets[agent]
		if !isFile && !IsPluginAgent(agent) {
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
	if len(agents) == 1 && IsPluginAgent(agents[0]) {
		if p.Type != "custom" {
			return p, fmt.Errorf("ui-assistant only supports custom profiles")
		}
		if p.Kind != "openai" {
			return p, fmt.Errorf("ui-assistant only supports the openai protocol family")
		}
		if p.KeyEnv != "" {
			return p, fmt.Errorf("ui-assistant does not accept keyEnv")
		}
		if p.SmallModel != "" {
			return p, fmt.Errorf("ui-assistant does not accept smallModel")
		}
		if p.ContextWindow != 0 && (p.ContextWindow < 4096 || p.ContextWindow > 2000000) {
			return p, fmt.Errorf("ui-assistant contextWindow must be between 4096 and 2000000")
		}
	}
	if len(agents) == 1 && agents[0] == AgentAitoolCLI {
		if p.Type != "custom" {
			return p, fmt.Errorf("aitoolcli only supports custom profiles")
		}
		if p.Kind != "openai" {
			return p, fmt.Errorf("aitoolcli only supports the openai protocol family")
		}
		if p.SmallModel != "" {
			return p, fmt.Errorf("aitoolcli does not accept smallModel")
		}
		if p.ContextWindow != 0 && (p.ContextWindow < 4096 || p.ContextWindow > 2000000) {
			return p, fmt.Errorf("aitoolcli contextWindow must be between 4096 and 2000000")
		}
	}
	if len(agents) == 1 && agents[0] != AgentCmdc && agents[0] != AgentAitoolCLI && (p.Kind == "openai-responses" || p.KeyEnv != "") {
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
	if IsPluginAgent(agent) {
		return nil, fmt.Errorf("%w: %s renders through the interop gateway, not a file", ErrPluginAgent, agent)
	}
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
	case AgentAgy:
		return renderAgy(profile, apiKey, existing)
	case AgentAitoolCLI:
		return renderAitoolCli(profile, apiKey, existing)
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

// ClaudeManagedEnvKeys lists the env keys managed by renderClaude and
// RevertManaged. Kept as a single source of truth so reconciliation and
// deactivation never drift.
var ClaudeManagedEnvKeys = []string{
	"ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY",
	"ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
	"ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL",
	"CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_CONTEXT_WINDOW",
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
func upsertTopLevelTomlKey(existing []byte, key, formattedValue string, onlyIfMissing bool) []byte {
	text := strings.ReplaceAll(string(existing), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	prefix := key + " ="
	prefixCompact := key + "="
	firstSection := len(lines)
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "[") {
			firstSection = i
			break
		}
		if strings.HasPrefix(trimmed, prefix) || strings.HasPrefix(trimmed, prefixCompact) {
			if onlyIfMissing {
				return existing
			}
			lines[i] = fmt.Sprintf("%s = %s", key, formattedValue)
			return []byte(strings.Join(lines, "\n"))
		}
	}
	insert := fmt.Sprintf("%s = %s", key, formattedValue)
	out := make([]string, 0, len(lines)+2)
	out = append(out, insert)
	if firstSection == 0 && len(lines) > 0 && strings.TrimSpace(lines[0]) != "" {
		out = append(out, "")
	}
	out = append(out, lines...)
	return []byte(strings.TrimLeft(strings.Join(out, "\n"), "\n"))
}

// EnsureCodexAuthFile writes {"OPENAI_API_KEY": apiKey} to a Codex auth.json
// file (0600) so `codex` can authenticate with custom OpenAI-compatible
// providers without requiring `codex login` or manual shell env exports.
func EnsureCodexAuthFile(path, apiKey string) error {
	if strings.TrimSpace(path) == "" || strings.TrimSpace(apiKey) == "" {
		return nil
	}
	doc := map[string]any{}
	if existing, err := os.ReadFile(path); err == nil {
		if trimmed := strings.TrimSpace(string(existing)); trimmed != "" {
			_ = json.Unmarshal([]byte(trimmed), &doc)
		}
	}
	doc["OPENAI_API_KEY"] = apiKey
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".codex-auth-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(out); err != nil {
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

// normalizeCodexBaseURL prepares a profile base URL for Codex. Codex appends
// /responses directly to base_url without adding /v1, so the version segment
// must survive. A bare origin (empty path) gets /v1 appended; any explicit path
// is kept verbatim.
func normalizeCodexBaseURL(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return trimmed
	}
	if parsed.Path == "" {
		parsed.Path = "/v1"
		return parsed.String()
	}
	return trimmed
}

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
	block.WriteString(fmt.Sprintf("base_url = %q\n", normalizeCodexBaseURL(p.BaseURL)))
	block.WriteString(fmt.Sprintf("wire_api = %q\n", wire))
	if apiKey != "" {
		block.WriteString("requires_openai_auth = true\n")
	}
	merged, err := upsertTomlTable(existing, "model_providers."+p.ID, block.String())
	if err != nil {
		return nil, err
	}
	merged = upsertTopLevelTomlKey(merged, "model_provider", fmt.Sprintf("%q", p.ID), false)
	if p.Model != "" {
		merged = upsertTopLevelTomlKey(merged, "model", fmt.Sprintf("%q", p.Model), true)
	}
	if p.ContextWindow > 0 {
		merged = upsertTopLevelTomlKey(merged, "model_context_window", fmt.Sprintf("%d", p.ContextWindow), false)
	}
	if p.Type != "official_api_key" {
		merged = upsertTopLevelTomlKey(merged, "web_search", `"disabled"`, true)
	}
	return merged, nil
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

// OpenCodeEntryAligned reports whether existing opencode.json already contains
// the exact provider.<profileID> fields rendered into desired. Other providers
// and user comments/fields are ignored so reconciliation performs zero writes
// when aligned.
func OpenCodeEntryAligned(existing, desired []byte, profileID string) (bool, error) {
	if len(strings.TrimSpace(string(existing))) == 0 {
		return false, nil
	}
	curRoot, _, err := parseJSONObject(existing, true)
	if err != nil {
		return false, fmt.Errorf("existing opencode.json is not valid JSON: %w", err)
	}
	wantRoot, _, err := parseJSONObject(desired, true)
	if err != nil {
		return false, fmt.Errorf("rendered opencode.json is not valid JSON: %w", err)
	}
	curProv, _ := curRoot["provider"].(map[string]any)
	wantProv, _ := wantRoot["provider"].(map[string]any)
	curRaw, _ := json.Marshal(curProv[profileID])
	wantRaw, _ := json.Marshal(wantProv[profileID])
	return string(curRaw) == string(wantRaw), nil
}

// CodexProfileAligned reports whether existing config.toml already carries the
// managed [model_providers.<profileID>] table and matching top-level
// model_provider line rendered into desired.
func CodexProfileAligned(existing, desired []byte, profileID string) bool {
	if len(strings.TrimSpace(string(existing))) == 0 {
		return false
	}
	header := fmt.Sprintf("[model_providers.%s]", profileID)
	curText := strings.ReplaceAll(string(existing), "\r\n", "\n")
	wantText := strings.ReplaceAll(string(desired), "\r\n", "\n")
	extract := func(text string) (string, bool) {
		lines := strings.Split(text, "\n")
		start := -1
		for i, line := range lines {
			if strings.TrimSpace(line) == header {
				start = i
				break
			}
		}
		if start < 0 {
			return "", false
		}
		end := len(lines)
		for i := start + 1; i < len(lines); i++ {
			if strings.HasPrefix(strings.TrimSpace(lines[i]), "[") {
				end = i
				break
			}
		}
		return strings.TrimSpace(strings.Join(lines[start:end], "\n")), true
	}
	curBlock, curOK := extract(curText)
	wantBlock, wantOK := extract(wantText)
	if !curOK || !wantOK || curBlock != wantBlock {
		return false
	}
	wantProviderLine := fmt.Sprintf("model_provider = %q", profileID)
	for _, line := range strings.Split(curText, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "[") {
			break
		}
		if trimmed == wantProviderLine {
			return true
		}
	}
	return false
}

// DshConfigAligned reports whether existing dsh config.json matches the three
// managed endpoint keys rendered into desired.
func DshConfigAligned(existing, desired []byte) (bool, error) {
	if len(strings.TrimSpace(string(existing))) == 0 {
		return false, nil
	}
	curRoot, _, err := parseJSONObject(existing, false)
	if err != nil {
		return false, fmt.Errorf("existing dsh config.json is not valid JSON: %w", err)
	}
	wantRoot, _, err := parseJSONObject(desired, false)
	if err != nil {
		return false, fmt.Errorf("rendered dsh config.json is not valid JSON: %w", err)
	}
	for _, key := range []string{"deepseekBaseUrl", "defaultModel", "modelProtocol"} {
		if fmt.Sprint(curRoot[key]) != fmt.Sprint(wantRoot[key]) {
			return false, nil
		}
	}
	return true, nil
}

// AitoolConfigAligned reports whether existing AITool context.json carries the
// activeProfile, defaultModel and managed profile entry rendered into desired.
func AitoolConfigAligned(existing, desired []byte, profileID string) (bool, error) {
	if len(strings.TrimSpace(string(existing))) == 0 {
		return false, nil
	}
	curRoot, _, err := parseJSONObject(existing, false)
	if err != nil {
		return false, fmt.Errorf("existing AITool context.json is not valid JSON: %w", err)
	}
	wantRoot, _, err := parseJSONObject(desired, false)
	if err != nil {
		return false, fmt.Errorf("rendered AITool context.json is not valid JSON: %w", err)
	}
	for _, key := range []string{"activeProfile", "defaultModel"} {
		if fmt.Sprint(curRoot[key]) != fmt.Sprint(wantRoot[key]) {
			return false, nil
		}
	}
	curProfiles, _ := curRoot["profiles"].(map[string]any)
	wantProfiles, _ := wantRoot["profiles"].(map[string]any)
	curRaw, _ := json.Marshal(curProfiles[profileID])
	wantRaw, _ := json.Marshal(wantProfiles[profileID])
	return string(curRaw) == string(wantRaw), nil
}

// CmdcEntryAligned reports whether existing cmdc providers.json already carries
// the exact provider.<profileID> entry rendered into desired.
func CmdcEntryAligned(existing, desired []byte, profileID string) (bool, error) {
	if len(strings.TrimSpace(string(existing))) == 0 {
		return false, nil
	}
	curRoot, _, err := parseJSONObject(existing, false)
	if err != nil {
		return false, fmt.Errorf("existing providers.json is not valid JSON: %w", err)
	}
	wantRoot, _, err := parseJSONObject(desired, false)
	if err != nil {
		return false, fmt.Errorf("rendered providers.json is not valid JSON: %w", err)
	}
	curProv, _ := curRoot["provider"].(map[string]any)
	wantProv, _ := wantRoot["provider"].(map[string]any)
	curRaw, _ := json.Marshal(curProv[profileID])
	wantRaw, _ := json.Marshal(wantProv[profileID])
	return string(curRaw) == string(wantRaw), nil
}

// AgySettingsAligned reports whether existing antigravity-cli settings.json
// matches the provider-owned model fields rendered into desired while ignoring
// user preferences such as permissions, statusLine, and trustedWorkspaces.
func AgySettingsAligned(existing, desired []byte, p Profile) (bool, error) {
	if len(strings.TrimSpace(string(existing))) == 0 {
		return false, nil
	}
	curRoot, _, err := parseJSONObject(existing, false)
	if err != nil {
		return false, fmt.Errorf("existing antigravity-cli settings.json is not valid JSON: %w", err)
	}
	wantRoot, _, err := parseJSONObject(desired, false)
	if err != nil {
		return false, fmt.Errorf("rendered antigravity-cli settings.json is not valid JSON: %w", err)
	}
	for _, key := range []string{"modelProvider", "model"} {
		curVal, curOK := curRoot[key]
		wantVal, wantOK := wantRoot[key]
		if curOK != wantOK {
			return false, nil
		}
		if curOK && fmt.Sprint(curVal) != fmt.Sprint(wantVal) {
			return false, nil
		}
	}
	if p.Type == "custom" {
		label := p.Label
		if label == "" {
			label = p.Model
		}
		wantModelName := fmt.Sprintf("gemini-api://%s/models/%s", normalizeAgyBaseURL(p.BaseURL), p.Model)
		curCfg, _ := curRoot["customModelsConfig"].(map[string]any)
		found := false
		for _, entry := range toAnySlice(curCfg["customModels"]) {
			item, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			if item["label"] == label && item["modelName"] == wantModelName {
				found = true
				break
			}
		}
		if !found {
			return false, nil
		}
	}
	return true, nil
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
	if IsPluginAgent(agent) {
		return nil, "", fmt.Errorf("%w: %s", ErrPluginAgent, agent)
	}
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
	if IsPluginAgent(agent) {
		return "", fmt.Errorf("%w: %s", ErrPluginAgent, agent)
	}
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
	return EnsureClaudeOnboardingFile(filepath.Join(filepath.Dir(settingsPath), ".claude.json"))
}

// EnsureClaudeOnboardingFile does the same for an explicit .claude.json path.
// It is additive: every other key (mcpServers, projects, oauth account fields)
// is preserved so an existing login is never dropped.
func EnsureClaudeOnboardingFile(claudeJSON string) error {
	dir := filepath.Dir(claudeJSON)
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

// AgyGatewayRoot normalizes an agy/Gemini gateway base URL by trimming
// surrounding spaces, trailing slashes and a trailing /v1 or /v1beta version
// segment while preserving any non-version path prefix. Both settings.json
// modelName rendering and env.sh GOOGLE_GEMINI_BASE_URL use this single root
// so a base URL pasted with or without a version suffix yields identical files.
func AgyGatewayRoot(raw string) string {
	base := strings.TrimRight(strings.TrimSpace(raw), "/")
	for _, suffix := range []string{"/v1beta", "/v1"} {
		if strings.HasSuffix(base, suffix) {
			base = strings.TrimSuffix(base, suffix)
			break
		}
	}
	return strings.TrimRight(base, "/")
}

// normalizeAgyBaseURL strips the scheme from AgyGatewayRoot so the
// gemini-api://<host>/models/<model> format is well formed.
func normalizeAgyBaseURL(raw string) string {
	base := AgyGatewayRoot(raw)
	base = strings.TrimPrefix(base, "https://")
	base = strings.TrimPrefix(base, "http://")
	return base
}

// IsMergeSafeConfig reports whether an agent's renderer merges provider-owned
// fields into the existing file instead of replacing it wholesale. A config
// file that changed outside AgentHub (for example because the CLI rewrote
// unrelated fields) can still be updated safely when its format is merge-safe.
func IsMergeSafeConfig(agent, path string) bool {
	switch agent {
	case AgentClaude, AgentAgy, AgentOpencode, AgentCmdc, AgentDsh, AgentAitoolCLI:
		switch strings.ToLower(filepath.Ext(path)) {
		case ".json", ".jsonc":
			return true
		}
	case AgentCodex:
		return strings.EqualFold(filepath.Ext(path), ".toml")
	}
	return false
}

// ValidateMergeConfig verifies that a drifted merge-safe target is still
// structurally readable. Invalid JSON is refused with an explicit path so the
// caller can roll back and tell the operator which file needs repair.
func ValidateMergeConfig(agent, path string, content []byte) error {
	if agent == AgentCodex {
		return nil
	}
	trimmed := strings.TrimSpace(string(content))
	if trimmed == "" {
		return nil
	}
	raw := trimmed
	if agent == AgentOpencode {
		raw = stripJSONComments(raw)
	}
	var root map[string]any
	if err := json.Unmarshal([]byte(raw), &root); err != nil {
		return fmt.Errorf("provider configuration %s is not valid JSON; repair or restore the file before saving: %w", path, err)
	}
	if root == nil {
		return fmt.Errorf("provider configuration %s must be a JSON object; repair or restore the file before saving", path)
	}
	return nil
}

// RevertManaged removes the fields a provider rendered from the current file
// while preserving unrelated changes made after activation. original is the
// pre-activation snapshot: managed keys that existed there are restored, keys
// the provider added are removed, and everything else in current is kept.
// A nil result means the file should be removed.
func RevertManaged(agent string, p Profile, original, current []byte) ([]byte, error) {
	if agent == AgentCodex {
		// TOML is edited textually and restoring original keeps recovery
		// deterministic for files the operator may have restructured.
		return original, nil
	}
	if len(strings.TrimSpace(string(current))) == 0 {
		return original, nil
	}
	allowComments := agent == AgentOpencode
	currentRoot, _, err := parseJSONObject(current, allowComments)
	if err != nil {
		return nil, fmt.Errorf("provider configuration is not valid JSON: %w", err)
	}
	var origRoot map[string]any
	if len(strings.TrimSpace(string(original))) == 0 {
		origRoot = map[string]any{}
	} else {
		origRoot, _, err = parseJSONObject(original, allowComments)
		if err != nil {
			// A baseline that is not parseable cannot be merged structurally;
			// fall back to the exact snapshot rather than corrupting current.
			return original, nil
		}
	}
	switch agent {
	case AgentClaude:
		env, _ := currentRoot["env"].(map[string]any)
		if env == nil {
			env = map[string]any{}
		}
		origEnv, _ := origRoot["env"].(map[string]any)
		for _, key := range ClaudeManagedEnvKeys {
			restoreJSONKey(env, origEnv, key)
		}
		if _, origHad := origRoot["env"]; origHad || len(env) > 0 {
			currentRoot["env"] = env
		} else {
			delete(currentRoot, "env")
		}
	case AgentAgy:
		restoreJSONKey(currentRoot, origRoot, "modelProvider")
		restoreJSONKey(currentRoot, origRoot, "model")
		if p.Type == "custom" {
			label := p.Label
			if label == "" {
				label = p.Model
			}
			modelName := fmt.Sprintf("gemini-api://%s/models/%s", normalizeAgyBaseURL(p.BaseURL), p.Model)
			curCfg, _ := currentRoot["customModelsConfig"].(map[string]any)
			origCfg, _ := origRoot["customModelsConfig"].(map[string]any)
			cfg := map[string]any{}
			for k, v := range curCfg {
				cfg[k] = v
			}
			kept := make([]any, 0)
			seen := map[string]bool{}
			for _, entry := range toAnySlice(cfg["customModels"]) {
				item, ok := entry.(map[string]any)
				if !ok {
					kept = append(kept, entry)
					continue
				}
				if item["label"] == label || item["modelName"] == modelName {
					continue
				}
				kept = append(kept, item)
				seen[fmt.Sprint(item["modelName"])] = true
			}
			for _, entry := range toAnySlice(origCfg["customModels"]) {
				item, ok := entry.(map[string]any)
				if !ok {
					kept = append(kept, entry)
					continue
				}
				if seen[fmt.Sprint(item["modelName"])] {
					continue
				}
				kept = append(kept, item)
				seen[fmt.Sprint(item["modelName"])] = true
			}
			if len(kept) > 0 {
				cfg["customModels"] = kept
			} else {
				delete(cfg, "customModels")
			}
			if len(cfg) > 0 {
				currentRoot["customModelsConfig"] = cfg
			} else {
				delete(currentRoot, "customModelsConfig")
			}
		}
	case AgentOpencode:
		restoreJSONProviderEntry(currentRoot, origRoot, "provider", p.ID)
		if _, ok := origRoot["$schema"]; ok {
			currentRoot["$schema"] = origRoot["$schema"]
		} else if currentRoot["$schema"] == "https://opencode.ai/config.json" {
			delete(currentRoot, "$schema")
		}
	case AgentCmdc:
		restoreJSONProviderEntry(currentRoot, origRoot, "provider", p.ID)
	case AgentDsh:
		for _, key := range []string{"deepseekBaseUrl", "defaultModel", "modelProtocol"} {
			restoreJSONKey(currentRoot, origRoot, key)
		}
	case AgentAitoolCLI:
		restoreJSONKey(currentRoot, origRoot, "activeProfile")
		restoreJSONKey(currentRoot, origRoot, "defaultModel")
		restoreJSONProviderEntry(currentRoot, origRoot, "profiles", p.ID)
	default:
		return original, nil
	}
	if len(currentRoot) == 0 {
		return nil, nil
	}
	return marshalIndent(currentRoot)
}

func parseJSONObject(raw []byte, allowComments bool) (map[string]any, bool, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return map[string]any{}, false, nil
	}
	if allowComments {
		trimmed = stripJSONComments(trimmed)
	}
	var root map[string]any
	if err := json.Unmarshal([]byte(trimmed), &root); err != nil {
		return nil, true, err
	}
	if root == nil {
		return nil, true, fmt.Errorf("must be a JSON object")
	}
	return root, true, nil
}

func restoreJSONKey(dst, src map[string]any, key string) {
	if value, ok := src[key]; ok {
		dst[key] = value
		return
	}
	delete(dst, key)
}

func restoreJSONProviderEntry(dst, src map[string]any, key, id string) {
	current, _ := dst[key].(map[string]any)
	if current == nil {
		current = map[string]any{}
	}
	orig, hasOrig := src[key].(map[string]any)
	if hasOrig {
		if value, ok := orig[id]; ok {
			current[id] = value
		} else {
			delete(current, id)
		}
	} else {
		delete(current, id)
	}
	if len(current) == 0 {
		if _, had := src[key]; had {
			dst[key] = current
		} else {
			delete(dst, key)
		}
		return
	}
	dst[key] = current
}

func toAnySlice(value any) []any {
	items, _ := value.([]any)
	return items
}

// renderAitoolCli writes the non-secret AITool CLI context document. The AITool
// CliHost rejects any secret field in this file, so only endpoint/default
// pointers are stored; model endpoints and keys remain in ServiceHost or env.
func renderAitoolCli(p Profile, _ string, existing []byte) ([]byte, error) {
	root := map[string]any{}
	if len(existing) > 0 {
		trimmed := strings.TrimSpace(string(existing))
		if trimmed != "" {
			if err := json.Unmarshal([]byte(trimmed), &root); err != nil || root == nil {
				return nil, fmt.Errorf("existing AITool context.json must be a JSON object")
			}
		}
	}
	root["schemaVersion"] = 1
	profiles, _ := root["profiles"].(map[string]any)
	if profiles == nil {
		profiles = map[string]any{}
	}
	endpoint := "http://127.0.0.1:5000/"
	if current, ok := root["endpoint"].(string); ok && strings.TrimSpace(current) != "" {
		endpoint = strings.TrimSpace(current)
	}
	entry, _ := profiles[p.ID].(map[string]any)
	if entry == nil {
		entry = map[string]any{}
	}
	if existingEndpoint, ok := entry["endpoint"].(string); ok && strings.TrimSpace(existingEndpoint) != "" {
		endpoint = strings.TrimSpace(existingEndpoint)
	}
	// tokenEnvVar is the ServiceHost bearer token variable, never the model
	// provider key env from the Agents Hub profile.
	tokenEnv := "AITOOL_API_TOKEN"
	if existingToken, ok := entry["tokenEnvVar"].(string); ok && strings.TrimSpace(existingToken) != "" {
		tokenEnv = strings.TrimSpace(existingToken)
	}
	entry["endpoint"] = endpoint
	if existingInstance, ok := entry["instanceId"].(string); ok && strings.TrimSpace(existingInstance) != "" {
		entry["instanceId"] = strings.TrimSpace(existingInstance)
	} else if instance := aitoolInstanceIDFromEnv(); instance != "" {
		entry["instanceId"] = instance
	}
	entry["tokenEnvVar"] = tokenEnv
	// Explicitly drop any accidental secret fields from the managed profile.
	delete(entry, "apiKey")
	delete(entry, "token")
	delete(entry, "password")
	delete(entry, "secret")
	profiles[p.ID] = entry
	root["profiles"] = profiles
	root["activeProfile"] = p.ID
	root["defaultModel"] = p.ID + "/" + p.Model
	if mode, _ := root["defaultExecutionMode"].(string); strings.TrimSpace(mode) == "" {
		root["defaultExecutionMode"] = "readonly"
	}
	if approval, _ := root["approvalPolicy"].(string); strings.TrimSpace(approval) == "" {
		root["approvalPolicy"] = "Default"
	}
	return marshalIndent(root)
}

func aitoolInstanceIDFromEnv() string {
	volume := strings.TrimSpace(os.Getenv("LWT_VOLUME_AITOOLCLI"))
	if volume == "" {
		return ""
	}
	dataRoot := filepath.Clean(filepath.Join(volume, "home"))
	sum := sha256.Sum256([]byte(filepath.ToSlash(dataRoot)))
	return "aitool-" + fmt.Sprintf("%x", sum)[:16]
}

func renderAgy(p Profile, apiKey string, existing []byte) ([]byte, error) {
	root := map[string]any{}
	if len(existing) > 0 {
		trimmed := strings.TrimSpace(string(existing))
		if trimmed != "" {
			if err := json.Unmarshal([]byte(trimmed), &root); err != nil || root == nil {
				return nil, fmt.Errorf("existing antigravity-cli settings.json must be a JSON object")
			}
		}
	}
	switch {
	case p.Type == "official_api_key" && apiKey == "":
		// Google OAuth login: the CLI owns the provider, only pin the model.
		delete(root, "modelProvider")
		if p.Model != "" {
			root["model"] = p.Model
		}
	case p.Type == "official_api_key":
		// Direct Gemini API key: the key itself travels via GEMINI_API_KEY.
		root["modelProvider"] = "gemini"
		if p.Model != "" {
			root["model"] = p.Model
		}
	case p.Type == "custom":
		root["modelProvider"] = "gemini"
		label := p.Label
		if label == "" {
			label = p.Model
		}
		modelName := fmt.Sprintf("gemini-api://%s/models/%s", normalizeAgyBaseURL(p.BaseURL), p.Model)
		config := nestedMap(root, "customModelsConfig")
		entries, _ := config["customModels"].([]any)
		updated := false
		for i, entry := range entries {
			item, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			if item["label"] == label || item["modelName"] == modelName {
				item["modelName"] = modelName
				item["label"] = label
				entries[i] = item
				updated = true
				break
			}
		}
		if !updated {
			entries = append(entries, map[string]any{"modelName": modelName, "label": label})
		}
		config["customModels"] = entries
		root["model"] = label
	default:
		root["modelProvider"] = "gemini"
		if p.Model != "" {
			root["model"] = p.Model
		}
	}
	return marshalIndent(root)
}
