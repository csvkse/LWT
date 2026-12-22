package backend

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	// ErrCodeRemoteProfileNotFound indicates the requested named remote profile does not exist.
	ErrCodeRemoteProfileNotFound = -32015
)

// ResolveAgentsHubStateDir locates the agents-hub state directory using the
// standard LWT sibling-volume precedence:
//  1. explicit stateDir setting (when non-empty)
//  2. platform-projected env var (LWT_VOLUME_AGENTS_HUB / LWT_VOLUME_AGENTS-HUB)
//  3. LWT_VOLUMES_ROOT/agents-hub/state (marks explicitRoot to enforce isolation)
//  4. sibling next to LWT_VOLUME_DIR (or its parent)
//  5. legacy default /app/data/plugins_data/volumes/agents-hub/state only when !explicitRoot
func ResolveAgentsHubStateDir(explicit string) string {
	if v := strings.TrimSpace(explicit); v != "" {
		return v
	}
	explicitRoot := false
	var candidates []string
	for _, envKey := range []string{"LWT_VOLUME_AGENTS_HUB", "LWT_VOLUME_AGENTS-HUB"} {
		if v := strings.TrimSpace(os.Getenv(envKey)); v != "" {
			candidates = append(candidates, filepath.Join(v, "state"))
			explicitRoot = true
		}
	}
	if root := strings.TrimSpace(os.Getenv("LWT_VOLUMES_ROOT")); root != "" {
		candidates = append(candidates, filepath.Join(root, "agents-hub", "state"))
		explicitRoot = true
	}
	if volDir := strings.TrimSpace(os.Getenv("LWT_VOLUME_DIR")); volDir != "" {
		candidates = append(candidates,
			filepath.Join(filepath.Dir(volDir), "agents-hub", "state"),
			filepath.Join(filepath.Dir(filepath.Dir(volDir)), "agents-hub", "state"),
		)
	}
	if !explicitRoot {
		candidates = append(candidates, "/app/data/plugins_data/volumes/agents-hub/state")
	}
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
	}
	return ""
}

var validRemoteProfileID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

type hubSettingsSnapshot struct {
	Providers []hubProviderProfile `json:"providers"`
}

type hubProviderProfile struct {
	ID            string   `json:"id"`
	Kind          string   `json:"kind"`
	BaseURL       string   `json:"baseUrl"`
	Model         string   `json:"model"`
	SmallModel    string   `json:"smallModel,omitempty"`
	ContextWindow int      `json:"contextWindow,omitempty"`
	Agents        []string `json:"agents"`
}

// ResolveRemoteProfile resolves a named provider stored by agents-hub into a
// per-request environment map without modifying any shared config files.
// Only validated profile IDs are accepted; arbitrary filesystem paths are rejected.
func ResolveRemoteProfile(stateDir, profileID, agentKind string) (map[string]string, int, error) {
	id := strings.TrimSpace(profileID)
	if !validRemoteProfileID.MatchString(id) {
		return nil, ErrCodeInvalidParams, fmt.Errorf("invalid remoteProfile id %q", id)
	}
	dir := ResolveAgentsHubStateDir(stateDir)
	if dir == "" {
		return nil, ErrCodeRemoteProfileNotFound, fmt.Errorf("remote profile store unavailable")
	}

	settingsBytes, err := os.ReadFile(filepath.Join(dir, "settings.json"))
	if err != nil {
		return nil, ErrCodeRemoteProfileNotFound, fmt.Errorf("remote profile store unavailable")
	}
	var snap hubSettingsSnapshot
	if err := json.Unmarshal(settingsBytes, &snap); err != nil {
		return nil, ErrCodeRemoteProfileNotFound, fmt.Errorf("remote profile store invalid")
	}

	var found *hubProviderProfile
	for i := range snap.Providers {
		if snap.Providers[i].ID == id {
			found = &snap.Providers[i]
			break
		}
	}
	if found == nil {
		return nil, ErrCodeRemoteProfileNotFound, fmt.Errorf("remoteProfile %q not found", id)
	}

	// Read secret key read-only; missing file is allowed only when provider has no key.
	secrets := map[string]string{}
	if secBytes, err := os.ReadFile(filepath.Join(dir, "provider-secrets.json")); err == nil {
		_ = json.Unmarshal(secBytes, &secrets)
	}
	apiKey := strings.TrimSpace(secrets[id])

	baseURL := strings.TrimRight(strings.TrimSpace(found.BaseURL), "/")
	kind := strings.ToLower(strings.TrimSpace(agentKind))
	out := map[string]string{}

	switch kind {
	case "claude", "":
		// Claude Code appends /v1/messages itself.
		if strings.HasSuffix(baseURL, "/v1") {
			baseURL = strings.TrimSuffix(baseURL, "/v1")
		}
		if baseURL != "" {
			out["ANTHROPIC_BASE_URL"] = baseURL
		}
		if apiKey != "" {
			out["ANTHROPIC_AUTH_TOKEN"] = apiKey
		}
		if found.Model != "" {
			out["ANTHROPIC_MODEL"] = found.Model
			for _, k := range []string{
				"ANTHROPIC_DEFAULT_OPUS_MODEL",
				"ANTHROPIC_DEFAULT_SONNET_MODEL",
				"ANTHROPIC_DEFAULT_HAIKU_MODEL",
				"ANTHROPIC_DEFAULT_FABLE_MODEL",
			} {
				out[k] = found.Model
			}
			out["CLAUDE_CODE_SUBAGENT_MODEL"] = found.Model
		}
		if found.SmallModel != "" {
			out["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = found.SmallModel
			out["ANTHROPIC_DEFAULT_SONNET_MODEL"] = found.SmallModel
		}
		if found.ContextWindow > 0 {
			out["CLAUDE_CODE_CONTEXT_WINDOW"] = fmt.Sprintf("%d", found.ContextWindow)
		}
	case "codex":
		if baseURL != "" {
			out["OPENAI_BASE_URL"] = baseURL
		}
		if apiKey != "" {
			out["OPENAI_API_KEY"] = apiKey
		}
	case "agy":
		if baseURL != "" {
			out["GOOGLE_GEMINI_BASE_URL"] = baseURL
		}
		if apiKey != "" {
			out["GEMINI_API_KEY"] = apiKey
		}
	default:
		return nil, ErrCodeInvalidParams, fmt.Errorf("remoteProfile does not support agent kind %q", agentKind)
	}

	if len(out) == 0 {
		return nil, ErrCodeRemoteProfileNotFound, fmt.Errorf("remoteProfile %q resolved to empty environment", id)
	}
	return out, 0, nil
}
