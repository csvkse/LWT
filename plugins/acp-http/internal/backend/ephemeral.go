package backend

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// JSON-RPC / ACP error codes exposed for ephemeral credential handling.
const (
	ErrCodeInvalidParams          = -32602
	ErrCodeInsufficientTransport  = -32010
	ErrCodeUnsupportedBackend     = -32011
	ErrCodeOAuthNotSupported      = -32012
	ErrCodeEphemeralConfigDisabled = -32013
	ErrCodeTooManyEphemeral       = -32014
)

const (
	ephemeralMaxValueBytes = 8 * 1024
	ephemeralMaxTotalBytes = 32 * 1024
	ephemeralMaxFileBytes  = 16 * 1024
	ephemeralInternalCode  = -32603
)

// EphemeralEnvWhitelist is the P0 minimal set of environment variables that may
// be injected into an ephemeral child process. Extend per protocol family.
var EphemeralEnvWhitelist = map[string]struct{}{
	"ANTHROPIC_API_KEY":             {},
	"ANTHROPIC_AUTH_TOKEN":          {},
	"ANTHROPIC_BASE_URL":            {},
	"ANTHROPIC_MODEL":               {},
	"ANTHROPIC_DEFAULT_OPUS_MODEL":  {},
	"ANTHROPIC_DEFAULT_SONNET_MODEL": {},
	"ANTHROPIC_DEFAULT_HAIKU_MODEL": {},
	"ANTHROPIC_DEFAULT_FABLE_MODEL": {},
	"CLAUDE_CODE_SUBAGENT_MODEL":    {},
	"CLAUDE_CODE_CONTEXT_WINDOW":    {},
	"OPENAI_API_KEY":                {},
	"OPENAI_BASE_URL":               {},
	"GEMINI_API_KEY":                {},
	"GOOGLE_GEMINI_BASE_URL":        {},
}

// EphemeralConfig describes per-request credential isolation for a backend child process.
type EphemeralConfig struct {
	Isolate bool              `json:"isolate,omitempty"`
	Files   map[string]string `json:"files,omitempty"`
}

var ephemeralAllowedFiles = map[string]struct{}{
	"settings.json": {},
	"config.toml":   {},
	"claude.json":   {},
}

var ephemeralInternalEnvKeys = map[string]struct{}{
	"LWT_INTERNAL_SECRET": {},
	"LWT_ACP_TOKEN":       {},
	"LWT_STATE_DIR":       {},
}

// ValidateEphemeralEnv validates raw environment overrides against the whitelist,
// size/character limits and BASE_URL rules. It returns a sanitized copy, the list
// of secret values (for redaction), an error code and an error.
func ValidateEphemeralEnv(raw map[string]string, allowLoopbackBaseURL bool) (envMap map[string]string, secretValues []string, errCode int, err error) {
	envMap = make(map[string]string, len(raw))
	keys := make([]string, 0, len(raw))
	for k := range raw {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	total := 0
	for _, k := range keys {
		v := raw[k]
		if _, ok := EphemeralEnvWhitelist[k]; !ok {
			return nil, nil, ErrCodeInvalidParams, fmt.Errorf("environment variable %q is not allowed in ephemeral config", k)
		}
		if strings.ContainsAny(v, "\x00\r\n") {
			return nil, nil, ErrCodeInvalidParams, fmt.Errorf("environment variable %q contains forbidden control characters", k)
		}
		if len(v) > ephemeralMaxValueBytes {
			return nil, nil, ErrCodeInvalidParams, fmt.Errorf("environment variable %q exceeds %d bytes", k, ephemeralMaxValueBytes)
		}
		total += len(v)
		if total > ephemeralMaxTotalBytes {
			return nil, nil, ErrCodeInvalidParams, fmt.Errorf("ephemeral environment exceeds %d bytes total", ephemeralMaxTotalBytes)
		}
		if strings.HasSuffix(k, "_BASE_URL") {
			if err := validateBaseURL(v, allowLoopbackBaseURL); err != nil {
				return nil, nil, ErrCodeInvalidParams, fmt.Errorf("invalid %s: %w", k, err)
			}
		} else if v != "" && !strings.HasSuffix(k, "_MODEL") && k != "CLAUDE_CODE_CONTEXT_WINDOW" {
			secretValues = append(secretValues, v)
		}
		envMap[k] = v
	}
	return envMap, secretValues, 0, nil
}

func validateBaseURL(raw string, allowLoopbackBaseURL bool) error {
	if raw == "" {
		return errors.New("base URL is empty")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("malformed URL: %w", err)
	}
	if u.Host == "" {
		return errors.New("base URL must include a host")
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
		return nil
	case "http":
		if !allowLoopbackBaseURL {
			return errors.New("plain http base URL is not allowed")
		}
		host := strings.ToLower(u.Hostname())
		switch host {
		case "127.0.0.1", "localhost", "::1":
			return nil
		default:
			return fmt.Errorf("plain http base URL only allowed for loopback hosts, got %q", host)
		}
	default:
		return fmt.Errorf("unsupported URL scheme %q", u.Scheme)
	}
}

// BuildChildEnv copies base (typically os.Environ()), strips platform-internal
// sensitive keys, and merges overrides. The input slice is never modified.
func BuildChildEnv(base []string, overrides map[string]string) []string {
	out := make([]string, 0, len(base)+len(overrides))
	for _, kv := range base {
		key := kv
		if idx := strings.IndexByte(kv, '='); idx >= 0 {
			key = kv[:idx]
		}
		if _, blocked := ephemeralInternalEnvKeys[key]; blocked {
			continue
		}
		if _, overridden := overrides[key]; overridden {
			continue
		}
		out = append(out, kv)
	}
	keys := make([]string, 0, len(overrides))
	for k := range overrides {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		out = append(out, k+"="+overrides[k])
	}
	return out
}

// PrepareEphemeralConfigDir validates credential files and, when cfg.Isolate is
// true, materializes them into a 0700 temp directory under stateDir/ephemeral with
// 0600 file permissions. It returns the directory, kind-specific env overrides,
// an idempotent cleanup function, an error code and an error.
func PrepareEphemeralConfigDir(stateDir, kind string, cfg EphemeralConfig) (dir string, envOverrides map[string]string, cleanup func(), errCode int, err error) {
	envOverrides = map[string]string{}
	cleanup = func() {}

	type entry struct {
		name    string
		content string
	}
	entries := make([]entry, 0, len(cfg.Files))
	names := make([]string, 0, len(cfg.Files))
	for name := range cfg.Files {
		names = append(names, name)
	}
	sort.Strings(names)

	for _, name := range names {
		content := cfg.Files[name]
		if strings.Contains(name, ".credentials.json") {
			return "", nil, nil, ErrCodeOAuthNotSupported, fmt.Errorf("OAuth credential file %q is not supported in ephemeral config", name)
		}
		if strings.Contains(content, "refresh_token") || strings.Contains(content, "refreshToken") {
			return "", nil, nil, ErrCodeOAuthNotSupported, fmt.Errorf("OAuth refresh token in %q is not supported in ephemeral config", name)
		}
		if name == "" || strings.Contains(name, "..") || strings.ContainsAny(name, "/\\") || filepath.Base(name) != name {
			return "", nil, nil, ErrCodeInvalidParams, fmt.Errorf("invalid ephemeral file name %q", name)
		}
		if _, ok := ephemeralAllowedFiles[name]; !ok {
			return "", nil, nil, ErrCodeInvalidParams, fmt.Errorf("ephemeral file %q is not in the allowed file list", name)
		}
		if len(content) > ephemeralMaxFileBytes {
			return "", nil, nil, ErrCodeInvalidParams, fmt.Errorf("ephemeral file %q exceeds %d bytes", name, ephemeralMaxFileBytes)
		}
		entries = append(entries, entry{name: name, content: content})
	}

	if !cfg.Isolate {
		return "", envOverrides, cleanup, 0, nil
	}

	baseDir := filepath.Join(stateDir, "ephemeral")
	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return "", nil, nil, ephemeralInternalCode, fmt.Errorf("create ephemeral base dir: %w", err)
	}
	dir, err = os.MkdirTemp(baseDir, "acp-cred-*")
	if err != nil {
		return "", nil, nil, ephemeralInternalCode, fmt.Errorf("create ephemeral config dir: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		_ = os.RemoveAll(dir)
		return "", nil, nil, ephemeralInternalCode, fmt.Errorf("chmod ephemeral config dir: %w", err)
	}

	cleanup = idempotentCleanup(dir)

	for _, e := range entries {
		target := filepath.Join(dir, e.name)
		if err := os.WriteFile(target, []byte(e.content), 0o600); err != nil {
			cleanup()
			return "", nil, nil, ephemeralInternalCode, fmt.Errorf("write ephemeral file %q: %w", e.name, err)
		}
		if err := os.Chmod(target, 0o600); err != nil {
			cleanup()
			return "", nil, nil, ephemeralInternalCode, fmt.Errorf("chmod ephemeral file %q: %w", e.name, err)
		}
	}

	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "claude":
		envOverrides["CLAUDE_CONFIG_DIR"] = dir
	case "codex":
		envOverrides["CODEX_HOME"] = dir
	default:
		envOverrides["HOME"] = dir
		envOverrides["XDG_CONFIG_HOME"] = dir
	}

	return dir, envOverrides, cleanup, 0, nil
}

func idempotentCleanup(dir string) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = os.RemoveAll(dir)
		})
	}
}
