package backend

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateEphemeralEnvAllowsWhitelist(t *testing.T) {
	raw := map[string]string{
		"ANTHROPIC_API_KEY":             "sk-ant-test-123",
		"ANTHROPIC_AUTH_TOKEN":          "tok-test-456",
		"ANTHROPIC_BASE_URL":            "https://api.example.com",
		"ANTHROPIC_MODEL":               "claude-sonnet-5-5",
		"ANTHROPIC_DEFAULT_OPUS_MODEL":  "stable-code-latest",
		"ANTHROPIC_DEFAULT_SONNET_MODEL": "stable-code-latest",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL": "stable-code-latest",
		"ANTHROPIC_DEFAULT_FABLE_MODEL": "stable-code-latest",
		"CLAUDE_CODE_SUBAGENT_MODEL":    "stable-code-latest",
		"CLAUDE_CODE_CONTEXT_WINDOW":    "200000",
		"OPENAI_API_KEY":                "sk-openai-test-789",
		"OPENAI_BASE_URL":               "https://openai.example.com/v1",
		"GEMINI_API_KEY":                "gm-test-abc",
		"GOOGLE_GEMINI_BASE_URL":        "https://gemini.example.com",
	}
	envMap, secrets, code, err := ValidateEphemeralEnv(raw, false)
	if err != nil || code != 0 {
		t.Fatalf("expected success, got code=%d err=%v", code, err)
	}
	if len(envMap) != len(raw) {
		t.Fatalf("expected %d env entries, got %d", len(raw), len(envMap))
	}
	// Secrets: API keys and auth token, excluding BASE_URL, MODEL, CONTEXT_WINDOW.
	if len(secrets) != 4 {
		t.Fatalf("expected 4 secret values, got %d: %v", len(secrets), secrets)
	}
	for _, s := range secrets {
		if strings.Contains(s, "example.com") || s == "200000" || s == "claude-sonnet-5-5" {
			t.Fatalf("non-secret value collected for redaction: %q", s)
		}
	}
}

func TestValidateEphemeralEnvRejectsNonWhitelist(t *testing.T) {
	for _, key := range []string{"PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "LWT_INTERNAL_SECRET", "HTTP_PROXY"} {
		_, _, code, err := ValidateEphemeralEnv(map[string]string{key: "x"}, false)
		if err == nil || code != ErrCodeInvalidParams {
			t.Fatalf("key %q: expected code %d, got code=%d err=%v", key, ErrCodeInvalidParams, code, err)
		}
	}
}

func TestValidateEphemeralEnvRejectsBadValues(t *testing.T) {
	_, _, code, _ := ValidateEphemeralEnv(map[string]string{"ANTHROPIC_API_KEY": "bad\nvalue"}, false)
	if code != ErrCodeInvalidParams {
		t.Fatalf("expected newline rejection code %d, got %d", ErrCodeInvalidParams, code)
	}
	_, _, code, _ = ValidateEphemeralEnv(map[string]string{"ANTHROPIC_API_KEY": "bad\x00value"}, false)
	if code != ErrCodeInvalidParams {
		t.Fatalf("expected NUL rejection code %d, got %d", ErrCodeInvalidParams, code)
	}
	_, _, code, _ = ValidateEphemeralEnv(map[string]string{"ANTHROPIC_API_KEY": "bad\rvalue"}, false)
	if code != ErrCodeInvalidParams {
		t.Fatalf("expected CR rejection code %d, got %d", ErrCodeInvalidParams, code)
	}
	_, _, code, _ = ValidateEphemeralEnv(map[string]string{"ANTHROPIC_API_KEY": strings.Repeat("a", 8*1024+1)}, false)
	if code != ErrCodeInvalidParams {
		t.Fatalf("expected per-value size rejection code %d, got %d", ErrCodeInvalidParams, code)
	}
	total := map[string]string{
		"ANTHROPIC_API_KEY":    strings.Repeat("a", 8*1024),
		"OPENAI_API_KEY":       strings.Repeat("b", 8*1024),
		"GEMINI_API_KEY":       strings.Repeat("c", 8*1024),
		"ANTHROPIC_AUTH_TOKEN": strings.Repeat("d", 8*1024),
		"ANTHROPIC_MODEL":      "m",
	}
	_, _, code, _ = ValidateEphemeralEnv(total, false)
	if code != ErrCodeInvalidParams {
		t.Fatalf("expected total size rejection code %d, got %d", ErrCodeInvalidParams, code)
	}
}

func TestValidateEphemeralEnvBaseURLRules(t *testing.T) {
	okHTTPS := []string{"https://api.example.com", "https://api.example.com/v1"}
	for _, v := range okHTTPS {
		if _, _, code, err := ValidateEphemeralEnv(map[string]string{"OPENAI_BASE_URL": v}, false); code != 0 || err != nil {
			t.Fatalf("expected https %q allowed, got code=%d err=%v", v, code, err)
		}
	}
	for _, v := range []string{
		"http://api.example.com",
		"ftp://api.example.com",
		"https://",
		"not-a-url",
		"http://192.0.2.1",
	} {
		if _, _, code, _ := ValidateEphemeralEnv(map[string]string{"OPENAI_BASE_URL": v}, false); code != ErrCodeInvalidParams {
			t.Fatalf("expected %q rejected, got code=%d", v, code)
		}
	}
	loopback := []string{"http://127.0.0.1:8080", "http://localhost:11434/v1", "http://[::1]:8080"}
	for _, v := range loopback {
		if _, _, code, err := ValidateEphemeralEnv(map[string]string{"OPENAI_BASE_URL": v}, true); code != 0 || err != nil {
			t.Fatalf("expected loopback %q allowed, got code=%d err=%v", v, code, err)
		}
		if _, _, code, _ := ValidateEphemeralEnv(map[string]string{"OPENAI_BASE_URL": v}, false); code != ErrCodeInvalidParams {
			t.Fatalf("expected loopback %q rejected when disabled, got code=%d", v, code)
		}
	}
}

func TestBuildChildEnvEphemeralStripsInternals(t *testing.T) {
	base := []string{
		"PATH=/usr/bin:/bin",
		"LWT_INTERNAL_SECRET=internal-secret",
		"LWT_ACP_TOKEN=acp-token",
		"LWT_STATE_DIR=/var/lib/lwt",
		"HOME=/root",
		"OPENAI_API_KEY=old-key",
	}
	before := append([]string(nil), base...)
	overrides := map[string]string{
		"OPENAI_API_KEY":    "new-key",
		"ANTHROPIC_API_KEY": "anthropic-key",
	}
	out := BuildChildEnv(base, overrides)

	// Base slice must be untouched.
	for i := range before {
		if base[i] != before[i] {
			t.Fatalf("input base modified at %d: %q != %q", i, base[i], before[i])
		}
	}
	if len(base) != len(before) {
		t.Fatalf("input base length changed: %d != %d", len(base), len(before))
	}

	joined := strings.Join(out, "\n")
	for _, blocked := range []string{"LWT_INTERNAL_SECRET", "LWT_ACP_TOKEN", "LWT_STATE_DIR", "old-key"} {
		if strings.Contains(joined, blocked) {
			t.Fatalf("child env still contains %q:\n%s", blocked, joined)
		}
	}
	env := map[string]string{}
	for _, kv := range out {
		if idx := strings.IndexByte(kv, '='); idx >= 0 {
			env[kv[:idx]] = kv[idx+1:]
		}
	}
	if env["OPENAI_API_KEY"] != "new-key" || env["ANTHROPIC_API_KEY"] != "anthropic-key" {
		t.Fatalf("overrides not merged: %v", env)
	}
	if env["PATH"] != "/usr/bin:/bin" || env["HOME"] != "/root" {
		t.Fatalf("non-sensitive base keys lost: %v", env)
	}
}

func TestPrepareEphemeralConfigDirRejectsOAuth(t *testing.T) {
	stateDir := t.TempDir()
	cases := []EphemeralConfig{
		{Isolate: true, Files: map[string]string{".credentials.json": `{"token":"x"}`}},
		{Isolate: true, Files: map[string]string{"claude.credentials.json": `{}`}},
		{Isolate: true, Files: map[string]string{"claude.json": `{"refresh_token":"abc"}`}},
		{Isolate: true, Files: map[string]string{"settings.json": `{"refreshToken":"abc"}`}},
		{Isolate: false, Files: map[string]string{"claude.json": `{"refresh_token":"abc"}`}},
	}
	for i, cfg := range cases {
		_, _, _, code, err := PrepareEphemeralConfigDir(stateDir, "claude", cfg)
		if err == nil || code != ErrCodeOAuthNotSupported {
			t.Fatalf("case %d: expected OAuth rejection code %d, got code=%d err=%v", i, ErrCodeOAuthNotSupported, code, err)
		}
	}
}

func TestPrepareEphemeralConfigDirRejectsTraversalAndNames(t *testing.T) {
	stateDir := t.TempDir()
	badNames := []string{
		"../settings.json",
		"a/../settings.json",
		"/etc/passwd",
		"sub/settings.json",
		"sub\\settings.json",
		"..",
		"evil.json",
		"settings.json/",
		"credentials.json",
	}
	for _, name := range badNames {
		cfg := EphemeralConfig{Isolate: true, Files: map[string]string{name: "{}"}}
		_, _, _, code, err := PrepareEphemeralConfigDir(stateDir, "claude", cfg)
		if err == nil || code != ErrCodeInvalidParams {
			t.Fatalf("name %q: expected code %d, got code=%d err=%v", name, ErrCodeInvalidParams, code, err)
		}
	}
}

func TestPrepareEphemeralConfigDirPermissionsAndCleanup(t *testing.T) {
	stateDir := t.TempDir()
	cfg := EphemeralConfig{
		Isolate: true,
		Files: map[string]string{
			"settings.json": `{"permissions":{"allow":["Read"]}}`,
			"config.toml":   "model = \"gpt-test\"\n",
		},
	}

	for _, tc := range []struct {
		kind string
		want map[string]bool
	}{
		{"claude", map[string]bool{"CLAUDE_CONFIG_DIR": true}},
		{"codex", map[string]bool{"CODEX_HOME": true}},
		{"agy", map[string]bool{"HOME": true, "XDG_CONFIG_HOME": true}},
		{"other", map[string]bool{"HOME": true, "XDG_CONFIG_HOME": true}},
	} {
		dir, envOverrides, cleanup, code, err := PrepareEphemeralConfigDir(stateDir, tc.kind, cfg)
		if err != nil || code != 0 {
			t.Fatalf("kind %s: expected success, got code=%d err=%v", tc.kind, code, err)
		}
		if !strings.HasPrefix(dir, filepath.Join(stateDir, "ephemeral")+string(os.PathSeparator)) {
			t.Fatalf("kind %s: dir %q not under stateDir/ephemeral", tc.kind, dir)
		}
		info, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("kind %s: stat dir: %v", tc.kind, err)
		}
		if perm := info.Mode().Perm(); perm != 0o700 {
			t.Fatalf("kind %s: expected dir perm 0700, got %o", tc.kind, perm)
		}
		if len(envOverrides) != len(tc.want) {
			t.Fatalf("kind %s: expected env overrides %v, got %v", tc.kind, tc.want, envOverrides)
		}
		for k := range tc.want {
			if envOverrides[k] != dir {
				t.Fatalf("kind %s: expected %s=%q, got %q", tc.kind, k, dir, envOverrides[k])
			}
		}
		for name, content := range cfg.Files {
			p := filepath.Join(dir, name)
			fi, err := os.Stat(p)
			if err != nil {
				t.Fatalf("kind %s: stat %s: %v", tc.kind, name, err)
			}
			if perm := fi.Mode().Perm(); perm != 0o600 {
				t.Fatalf("kind %s: expected file %s perm 0600, got %o", tc.kind, name, perm)
			}
			got, err := os.ReadFile(p)
			if err != nil || string(got) != content {
				t.Fatalf("kind %s: file %s content mismatch: got %q err=%v", tc.kind, name, string(got), err)
			}
		}
		cleanup()
		cleanup() // idempotent
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("kind %s: expected cleanup to remove %q, stat err=%v", tc.kind, dir, err)
		}
	}
}

func TestPrepareEphemeralConfigDirNoIsolateIsNoop(t *testing.T) {
	stateDir := t.TempDir()
	cfg := EphemeralConfig{
		Isolate: false,
		Files:   map[string]string{"claude.json": `{"theme":"dark"}`},
	}
	dir, envOverrides, cleanup, code, err := PrepareEphemeralConfigDir(stateDir, "claude", cfg)
	if err != nil || code != 0 {
		t.Fatalf("expected success, got code=%d err=%v", code, err)
	}
	if dir != "" {
		t.Fatalf("expected empty dir when isolate=false, got %q", dir)
	}
	if len(envOverrides) != 0 {
		t.Fatalf("expected no env overrides when isolate=false, got %v", envOverrides)
	}
	cleanup()
	if _, err := os.Stat(filepath.Join(stateDir, "ephemeral")); !os.IsNotExist(err) {
		t.Fatalf("expected no ephemeral dir created when isolate=false, stat err=%v", err)
	}
}

func TestPrepareEphemeralConfigDirRejectsOversizeFile(t *testing.T) {
	stateDir := t.TempDir()
	cfg := EphemeralConfig{
		Isolate: true,
		Files:   map[string]string{"settings.json": strings.Repeat("a", 16*1024+1)},
	}
	_, _, _, code, err := PrepareEphemeralConfigDir(stateDir, "claude", cfg)
	if err == nil || code != ErrCodeInvalidParams {
		t.Fatalf("expected oversize rejection code %d, got code=%d err=%v", ErrCodeInvalidParams, code, err)
	}
}

func TestEphemeralErrorCodeConstants(t *testing.T) {
	if ErrCodeInvalidParams != -32602 ||
		ErrCodeInsufficientTransport != -32010 ||
		ErrCodeUnsupportedBackend != -32011 ||
		ErrCodeOAuthNotSupported != -32012 ||
		ErrCodeEphemeralConfigDisabled != -32013 ||
		ErrCodeTooManyEphemeral != -32014 {
		t.Fatalf("error code constants mismatch")
	}
}
