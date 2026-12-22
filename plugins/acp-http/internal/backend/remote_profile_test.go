package backend

import (
	"os"
	"path/filepath"
	"testing"
)

func writeHubState(t *testing.T, stateDir, id, baseURL, model, secret string) {
	t.Helper()
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	settings := `{"providers":[{"id":"` + id + `","kind":"anthropic","baseUrl":"` + baseURL + `","model":"` + model + `"}]}`
	if err := os.WriteFile(filepath.Join(stateDir, "settings.json"), []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}
	secrets := `{"` + id + `":"` + secret + `"}`
	if err := os.WriteFile(filepath.Join(stateDir, "provider-secrets.json"), []byte(secrets), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestResolveAgentsHubStateDir_PrecedenceAndIsolation(t *testing.T) {
	tmp := t.TempDir()
	explicitDir := filepath.Join(tmp, "explicit-state")
	envVol := filepath.Join(tmp, "env-agents-hub")
	envState := filepath.Join(envVol, "state")
	rootDir := filepath.Join(tmp, "custom-volumes")
	rootState := filepath.Join(rootDir, "agents-hub", "state")
	siblingRoot := filepath.Join(tmp, "sibling-volumes")
	siblingSelf := filepath.Join(siblingRoot, "acp-http")
	siblingState := filepath.Join(siblingRoot, "agents-hub", "state")

	for _, d := range []string{explicitDir, envState, rootState, siblingSelf, siblingState} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Explicit setting wins over all env vars.
	t.Setenv("LWT_VOLUME_AGENTS_HUB", envVol)
	t.Setenv("LWT_VOLUME_AGENTS-HUB", "")
	t.Setenv("LWT_VOLUMES_ROOT", rootDir)
	t.Setenv("LWT_VOLUME_DIR", siblingSelf)
	if got := ResolveAgentsHubStateDir(explicitDir); got != explicitDir {
		t.Fatalf("explicit precedence failed: got %q, want %q", got, explicitDir)
	}

	// 2. LWT_VOLUME_AGENTS_HUB wins over LWT_VOLUMES_ROOT.
	if got := ResolveAgentsHubStateDir(""); got != envState {
		t.Fatalf("LWT_VOLUME_AGENTS_HUB failed: got %q, want %q", got, envState)
	}

	// 3. LWT_VOLUME_AGENTS-HUB (hyphenated platform projection) works when underscore var is unset.
	t.Setenv("LWT_VOLUME_AGENTS_HUB", "")
	t.Setenv("LWT_VOLUME_AGENTS-HUB", envVol)
	if got := ResolveAgentsHubStateDir(""); got != envState {
		t.Fatalf("LWT_VOLUME_AGENTS-HUB failed: got %q, want %q", got, envState)
	}

	// 4. LWT_VOLUMES_ROOT wins over LWT_VOLUME_DIR sibling.
	t.Setenv("LWT_VOLUME_AGENTS-HUB", "")
	if got := ResolveAgentsHubStateDir(""); got != rootState {
		t.Fatalf("LWT_VOLUMES_ROOT failed: got %q, want %q", got, rootState)
	}

	// 5. LWT_VOLUME_DIR sibling derivation works when no explicit root env is set.
	t.Setenv("LWT_VOLUMES_ROOT", "")
	if got := ResolveAgentsHubStateDir(""); got != siblingState {
		t.Fatalf("LWT_VOLUME_DIR sibling failed: got %q, want %q", got, siblingState)
	}

	// 6. Strict isolation: when LWT_VOLUMES_ROOT is set to an empty/missing dir,
	// it must NOT fall back to /app/data/plugins_data/volumes/agents-hub/state.
	emptyRoot := filepath.Join(tmp, "missing-root")
	t.Setenv("LWT_VOLUMES_ROOT", emptyRoot)
	t.Setenv("LWT_VOLUME_DIR", "")
	if got := ResolveAgentsHubStateDir(""); got != "" {
		t.Fatalf("expected empty dir when isolated LWT_VOLUMES_ROOT has no agents-hub, got %q", got)
	}
}

func TestResolveRemoteProfile_UsesIsolatedVolumesRoot(t *testing.T) {
	tmp := t.TempDir()
	rootA := filepath.Join(tmp, "env-a")
	rootB := filepath.Join(tmp, "env-b")
	writeHubState(t, filepath.Join(rootA, "agents-hub", "state"), "p1", "https://a.example.com", "model-a", "sk-secret-a")
	writeHubState(t, filepath.Join(rootB, "agents-hub", "state"), "p1", "https://b.example.com", "model-b", "sk-secret-b")

	t.Setenv("LWT_VOLUME_AGENTS_HUB", "")
	t.Setenv("LWT_VOLUME_AGENTS-HUB", "")
	t.Setenv("LWT_VOLUME_DIR", "")

	t.Setenv("LWT_VOLUMES_ROOT", rootA)
	envA, code, err := ResolveRemoteProfile("", "p1", "claude")
	if err != nil || code != 0 {
		t.Fatalf("envA resolve failed: code=%d err=%v", code, err)
	}
	if envA["ANTHROPIC_BASE_URL"] != "https://a.example.com" || envA["ANTHROPIC_AUTH_TOKEN"] != "sk-secret-a" {
		t.Fatalf("unexpected envA result: %+v", envA)
	}

	t.Setenv("LWT_VOLUMES_ROOT", rootB)
	envB, code, err := ResolveRemoteProfile("", "p1", "claude")
	if err != nil || code != 0 {
		t.Fatalf("envB resolve failed: code=%d err=%v", code, err)
	}
	if envB["ANTHROPIC_BASE_URL"] != "https://b.example.com" || envB["ANTHROPIC_AUTH_TOKEN"] != "sk-secret-b" {
		t.Fatalf("unexpected envB result: %+v", envB)
	}

	// Missing isolated root must return ErrCodeRemoteProfileNotFound rather than falling back.
	t.Setenv("LWT_VOLUMES_ROOT", filepath.Join(tmp, "nonexistent"))
	_, code, err = ResolveRemoteProfile("", "p1", "claude")
	if err == nil || code != ErrCodeRemoteProfileNotFound {
		t.Fatalf("expected ErrCodeRemoteProfileNotFound for missing isolated root, got code=%d err=%v", code, err)
	}
}
