package hub

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

const testToken = "test-token"

// newTestServer builds a server over a temporary .agents layout.
func newTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "skills", "alpha"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "skills", "alpha", "SKILL.md"),
		[]byte("---\nname: alpha\ndescription: demo\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "CLAUDE.md"), []byte("# master prompt\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	volume := t.TempDir()
	volumesRoot := t.TempDir()
	// Always isolate projected LWT volume env vars so running `go test` inside a
	// live Paseo/LWT container can never overwrite real agent OAuth tokens.
	t.Setenv("LWT_VOLUMES_ROOT", volumesRoot)
	t.Setenv("LWT_VOLUME_PASEO", "")
	t.Setenv("LWT_VOLUME_ORCA", "")
	t.Setenv("LWT_VOLUME_CLOUDCLI", "")
	t.Setenv("LWT_VOLUME_DSH", "")
	t.Setenv("LWT_VOLUME_DIR", volume)
	srv, err := New(Config{Root: root, VolumeDir: volume, BridgeTok: testToken, Version: "test"})
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return srv, root
}

// do issues an authorized request and decodes the JSON body.
func do(t *testing.T, srv *Server, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("X-CloudCLI-Bridge-Token", testToken)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	out := map[string]any{}
	if rec.Body.Len() > 0 {
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
	}
	return rec.Code, out
}

func TestHealthIsPublic(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("health status = %d", rec.Code)
	}
}

func TestAuthRequired(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}

func TestInventoryListsSkills(t *testing.T) {
	srv, _ := newTestServer(t)
	code, body := do(t, srv, http.MethodGet, "/inventory", nil)
	if code != http.StatusOK {
		t.Fatalf("inventory status = %d", code)
	}
	snapshot, _ := body["snapshot"].(map[string]any)
	skills, _ := snapshot["skills"].([]any)
	if len(skills) != 1 {
		t.Fatalf("skills = %d, want 1", len(skills))
	}
}

// Writes are refused until both allowWrites and confirm are set, and the
// refusal is a typed error rather than a silent no-op.
func TestApplyRequiresWritesAndConfirm(t *testing.T) {
	srv, root := newTestServer(t)
	target := filepath.Join(t.TempDir(), "CLAUDE.md")

	// Configure a prompt target pointing outside the source root.
	code, _ := do(t, srv, http.MethodPut, "/config", map[string]any{
		"promptSources": map[string]string{"claude": target},
		"confirm":       true,
	})
	if code != http.StatusForbidden {
		t.Fatalf("config without allowWrites = %d, want 403", code)
	}

	code, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"promptSources": map[string]string{"claude": target},
		"allowWrites":   true,
		"confirm":       true,
	})
	if code != http.StatusOK {
		t.Fatalf("config with allowWrites = %d, want 200", code)
	}

	code, preview := do(t, srv, http.MethodPost, "/preview", nil)
	if code != http.StatusOK {
		t.Fatalf("preview = %d: %v", code, preview)
	}
	plan, _ := preview["plan"].(map[string]any)
	planID, _ := plan["id"].(string)
	if planID == "" {
		t.Fatal("preview returned no plan id")
	}

	// Without confirm the apply is refused and nothing is written.
	code, _ = do(t, srv, http.MethodPost, "/apply", map[string]any{"planId": planID})
	if code != http.StatusBadRequest {
		t.Fatalf("apply without confirm = %d, want 400", code)
	}
	if _, err := os.Stat(target); err == nil {
		t.Fatal("target written despite missing confirm")
	}

	code, applied := do(t, srv, http.MethodPost, "/apply", map[string]any{"planId": planID, "confirm": true})
	if code != http.StatusOK {
		t.Fatalf("apply = %d: %v", code, applied)
	}
	written, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("target not written: %v", err)
	}
	master, err := os.ReadFile(filepath.Join(root, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(written, master) {
		t.Fatalf("generated copy differs from master")
	}
}

// A plan cannot be replayed: the second apply must fail rather than silently
// rewriting the file.
func TestPlanIsSingleUse(t *testing.T) {
	srv, _ := newTestServer(t)
	target := filepath.Join(t.TempDir(), "AGENTS.md")
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"promptSources": map[string]string{"codex": target},
		"allowWrites":   true,
		"confirm":       true,
	})

	_, preview := do(t, srv, http.MethodPost, "/preview", nil)
	plan, _ := preview["plan"].(map[string]any)
	planID, _ := plan["id"].(string)

	if code, _ := do(t, srv, http.MethodPost, "/apply", map[string]any{"planId": planID, "confirm": true}); code != http.StatusOK {
		t.Fatalf("first apply = %d", code)
	}
	if code, _ := do(t, srv, http.MethodPost, "/apply", map[string]any{"planId": planID, "confirm": true}); code != http.StatusGone {
		t.Fatalf("second apply = %d, want 410", code)
	}
}

// A master prompt containing a credential is never distributed.
func TestPreviewRejectsCredentialInMaster(t *testing.T) {
	srv, root := newTestServer(t)
	if err := os.WriteFile(filepath.Join(root, "CLAUDE.md"),
		[]byte("token: sk-ant-mock-value-xxxxxxxxxxxxxxxx\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, body := do(t, srv, http.MethodPost, "/preview", nil)
	if code != http.StatusConflict {
		t.Fatalf("preview = %d, want 409: %v", code, body)
	}
}

func TestDenylistedTargetIsBlocked(t *testing.T) {
	srv, _ := newTestServer(t)
	target := filepath.Join(t.TempDir(), ".credentials.json")
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"promptSources": map[string]string{"claude": target},
		"allowWrites":   true,
		"confirm":       true,
	})

	_, preview := do(t, srv, http.MethodPost, "/preview", nil)
	plan, _ := preview["plan"].(map[string]any)
	blocked, _ := plan["blocked"].([]any)
	if len(blocked) == 0 {
		t.Fatal("denylisted target was not blocked")
	}
}

// Settings survive a restart because they are persisted, not held in memory.
func TestSettingsPersist(t *testing.T) {
	srv, root := newTestServer(t)
	target := filepath.Join(t.TempDir(), "CLAUDE.md")
	if code, _ := do(t, srv, http.MethodPut, "/config", map[string]any{
		"promptSources": map[string]string{"claude": target},
		"allowWrites":   true,
		"confirm":       true,
	}); code != http.StatusOK {
		t.Fatalf("config = %d", code)
	}

	reloaded, err := store.Open(srv.cfg.VolumeDir)
	if err != nil {
		t.Fatal(err)
	}
	defer reloaded.Close()
	cfg, err := reloaded.LoadSettings(root)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.AllowWrites {
		t.Error("allowWrites not persisted")
	}
	if cfg.PromptSources["claude"] != target {
		t.Errorf("prompt target not persisted: %q", cfg.PromptSources["claude"])
	}
}

// Job submission returns 202 and completes asynchronously.
func TestGitStatusIsReadOnly(t *testing.T) {
	srv, _ := newTestServer(t)
	code, body := do(t, srv, http.MethodGet, "/git/status", nil)
	if code != http.StatusOK {
		t.Fatalf("git status = %d", code)
	}
	status, _ := body["status"].(map[string]any)
	// The temp directory is not a git checkout; the endpoint must say so
	// instead of failing.
	if available, _ := status["available"].(bool); available {
		t.Error("temp dir reported as a git repository")
	}
}

// Saving a provider keeps the key out of the settings payload and out of every
// read response; only a presence flag is exposed.
func TestProviderSaveDoesNotEchoKey(t *testing.T) {
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})

	code, body := do(t, srv, http.MethodPut, "/providers/gw", map[string]any{
		"id":      "gw",
		"label":   "Gateway",
		"kind":    "anthropic",
		"baseUrl": "https://example.com/v1",
		"model":   "stable-code-latest",
		"agents":  []string{"claude"},
		"apiKey":  "provider-key-for-test",
		"confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save provider = %d: %v", code, body)
	}
	if strings.Contains(mustJSON(t, body), "provider-key-for-test") {
		t.Fatal("save response echoed the key")
	}

	code, list := do(t, srv, http.MethodGet, "/providers", nil)
	if code != http.StatusOK {
		t.Fatalf("list = %d", code)
	}
	if strings.Contains(mustJSON(t, list), "provider-key-for-test") {
		t.Fatal("list response echoed the key")
	}
	items, _ := list["providers"].([]any)
	if len(items) != 1 {
		t.Fatalf("providers = %d, want 1", len(items))
	}
	first, _ := items[0].(map[string]any)
	if first["hasKey"] != true {
		t.Error("hasKey not reported")
	}
}

func TestProviderRejectsBadProfile(t *testing.T) {
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	code, body := do(t, srv, http.MethodPut, "/providers/bad", map[string]any{
		"id": "bad", "baseUrl": "not-a-url", "model": "m", "confirm": true,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("bad profile = %d, want 400: %v", code, body)
	}
}

func TestProviderPreviewMasksKey(t *testing.T) {
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	_, _ = do(t, srv, http.MethodPut, "/providers/gw", map[string]any{
		"id": "gw", "baseUrl": "https://example.com/v1", "model": "m",
		"agents": []string{"claude"}, "apiKey": "sk-should-be-masked", "confirm": true,
	})
	code, body := do(t, srv, http.MethodPost, "/providers/gw/preview", nil)
	if code != http.StatusOK {
		t.Fatalf("preview = %d: %v", code, body)
	}
	raw := mustJSON(t, body)
	if strings.Contains(raw, "sk-should-be-masked") {
		t.Fatal("preview leaked the key")
	}
	if !strings.Contains(raw, "***") {
		t.Error("preview did not show a mask marker")
	}
}

func TestProviderActivationRequiresWrites(t *testing.T) {
	srv, _ := newTestServer(t)
	// Writes disabled: activation must be refused before touching any file.
	code, body := do(t, srv, http.MethodPost, "/providers/gw/activate", map[string]any{"confirm": true})
	if code != http.StatusForbidden {
		t.Fatalf("activate without writes = %d, want 403: %v", code, body)
	}
}

func TestSingleTargetProviderSwitch(t *testing.T) {
	srv, _ := newTestServer(t)
	dir := t.TempDir()
	cmdc := filepath.Join(dir, "providers.json")
	dsh := filepath.Join(dir, "dsh", "config.json")
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"allowWrites": true, "confirm": true,
		"providerTargets": map[string]string{"cmdc": cmdc, "dsh": dsh},
	})
	save := func(id string, agents []string, key string, want int) {
		t.Helper()
		code, body := do(t, srv, http.MethodPut, "/providers/"+id, map[string]any{
			"id": id, "kind": "openai", "baseUrl": "https://example.com/v1",
			"model": id, "agents": agents, "apiKey": key, "confirm": true,
		})
		if code != want {
			t.Fatalf("save %s = %d: %v", id, code, body)
		}
	}
	save("draft", []string{}, "", http.StatusBadRequest)
	save("multi", []string{"cmdc", "dsh"}, "", http.StatusBadRequest)
	for _, data := range []struct{ id, target string }{{"a", "cmdc"}, {"d", "dsh"}, {"b", "cmdc"}} {
		save(data.id, []string{data.target}, "", http.StatusOK)
		if _, err := srv.applyProvider(t.Context(), data.id, data.target, ""); err != nil {
			t.Fatal(err)
		}
	}
	if active := srv.Settings().ActiveByAgent; active["cmdc"] != "b" || active["dsh"] != "d" {
		t.Fatalf("unexpected active providers: %v", active)
	}
	old, err := os.ReadFile(dsh)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(dsh), "secrets.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	save("broken", []string{"dsh"}, "synthetic-key", http.StatusOK)
	if _, err := srv.applyProvider(t.Context(), "broken", "dsh", ""); err == nil {
		t.Fatal("DSH activation unexpectedly succeeded with an invalid secrets file")
	}
	current, err := os.ReadFile(dsh)
	if err != nil || string(current) != string(old) || srv.Settings().ActiveByAgent["dsh"] != "d" {
		t.Fatal("failed activation changed the previous DSH configuration or active provider")
	}
	if _, err := srv.deactivateProvider(t.Context(), "b"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(cmdc); !os.IsNotExist(err) || srv.Settings().ActiveByAgent["cmdc"] != "" {
		t.Fatal("deactivation did not restore the original cmdc state")
	}
}

func TestOfficialCmdcProfileAppliesAndRestoresNativeAuth(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	auth := cmdcAuthPath()
	if err := os.MkdirAll(filepath.Dir(auth), 0o700); err != nil {
		t.Fatal(err)
	}
	original := []byte(`{"apiKey":"original-synthetic-key","userName":"original-user"}`)
	if err := os.WriteFile(auth, original, 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	code, body := do(t, srv, http.MethodPut, "/providers/official", map[string]any{
		"id": "official", "type": "official_api_key", "agents": []string{"cmdc"},
		"apiKey": "synthetic-official-key", "confirm": true,
	})
	if code != http.StatusOK || strings.Contains(mustJSON(t, body), "synthetic-official-key") {
		t.Fatalf("official save failed or echoed the key: %d", code)
	}
	if _, err := srv.applyProvider(t.Context(), "official", "cmdc", ""); err != nil {
		t.Fatal(err)
	}
	if srv.Settings().ActiveByAgent["cmdc"] != "official" {
		t.Fatal("official cmdc profile was not activated")
	}
	native, err := os.ReadFile(auth)
	if err != nil || !strings.Contains(string(native), "synthetic-official-key") ||
		strings.Contains(string(native), "original-user") {
		t.Fatal("native credential was not replaced or retained stale account metadata")
	}
	code, preview := do(t, srv, http.MethodPost, "/providers/official/preview", nil)
	if code != http.StatusOK || strings.Contains(mustJSON(t, preview), "synthetic-official-key") {
		t.Fatal("official preview failed or leaked the key")
	}
	if _, err := srv.deactivateProvider(t.Context(), "official"); err != nil {
		t.Fatal(err)
	}
	native, err = os.ReadFile(auth)
	if err != nil || string(native) != string(original) {
		t.Fatal("native credential was not restored")
	}
	code, body = do(t, srv, http.MethodPut, "/providers/codex-official", map[string]any{
		"id": "codex-official", "type": "official_api_key", "agents": []string{"codex"},
		"apiKey": "synthetic-codex-key", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save codex official profile: %d", code)
	}
	code, body = do(t, srv, http.MethodPost, "/providers/codex-official/activate", map[string]any{"confirm": true})
	if code != http.StatusConflict || !strings.Contains(mustJSON(t, body), "OFFICIAL_LAUNCH_UNSUPPORTED") {
		t.Fatalf("official activation = %d: %v", code, body)
	}
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// A profile must reach both the terminal CLI (home) and CloudCLI (its volume),
// so the primary target stays in the operator's home and the cloud path is a
// mirror, not a replacement.
func TestProviderTargetsPreferCloudcliVolume(t *testing.T) {
	srv, _ := newTestServer(t)
	volume := t.TempDir()
	if err := os.MkdirAll(filepath.Join(volume, "home", ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	})

	mirrors := srv.agentMirrorTargets(provider.AgentClaude)
	home := agentHomeDir()
	wantPrimary := filepath.Join(home, ".claude", "settings.json")
	wantCloud := filepath.Join(volume, "home", ".claude", "settings.json")
	if len(mirrors) != 2 || mirrors[0] != wantPrimary || mirrors[1] != wantCloud {
		t.Fatalf("claude mirrors = %v, want [%s %s]", mirrors, wantPrimary, wantCloud)
	}
	codex := srv.agentMirrorTargets(provider.AgentCodex)
	if len(codex) != 2 || codex[1] != filepath.Join(volume, "home", ".codex", "config.toml") {
		t.Fatalf("codex mirrors = %v", codex)
	}
}

// Activating a custom claude provider writes both settings.json files and marks
// hasCompletedOnboarding in both .claude.json files without dropping keys.
func TestClaudeActivationMirrorsAndSkipsOnboarding(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	homeState := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(homeState, []byte(`{"mcpServers":{"keep":{}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	volume := t.TempDir()
	cloudSettings := filepath.Join(volume, "home", ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(cloudSettings), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cloudSettings, []byte(`{"env":{"KEEP":"yes"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	})
	if code, body := do(t, srv, http.MethodPut, "/providers/gw", map[string]any{
		"id": "gw", "baseUrl": "https://example.com/v1", "model": "m",
		"agents": []string{"claude"}, "apiKey": "provider-key-for-test", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save = %d: %v", code, body)
	}
	if res, err := srv.applyProvider(t.Context(), "gw", "claude", ""); err != nil {
		t.Fatalf("apply: %v", err)
	} else {
		t.Logf("apply result: %#v", res)
		t.Logf("mirrors: %v home=%s", srv.agentMirrorTargets("claude"), agentHomeDir())
	}
	for _, path := range []string{filepath.Join(home, ".claude", "settings.json"), cloudSettings} {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		if !strings.Contains(string(raw), "ANTHROPIC_BASE_URL") {
			t.Errorf("%s missing ANTHROPIC_BASE_URL", path)
		}
	}
	for _, path := range []string{homeState, filepath.Join(volume, "home", ".claude.json"), filepath.Join(volume, "home", ".claude", ".claude.json")} {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("%s not JSON: %v", path, err)
		}
		if doc["hasCompletedOnboarding"] != true {
			t.Errorf("%s onboarding not set", path)
		}
	}
	raw, _ := os.ReadFile(homeState)
	if !strings.Contains(string(raw), `"mcpServers"`) {
		t.Error("existing .claude.json keys were dropped")
	}

	if _, err := srv.deactivateProvider(t.Context(), "gw"); err != nil {
		t.Fatalf("deactivate: %v", err)
	}
	if srv.Settings().ActiveByAgent["claude"] != "" {
		t.Error("activeByAgent claude not cleared")
	}
	for _, path := range []string{filepath.Join(home, ".claude", "settings.json"), cloudSettings} {
		raw, err := os.ReadFile(path)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			t.Fatalf("read %s: %v", path, err)
		}
		if strings.Contains(string(raw), "ANTHROPIC_BASE_URL") {
			t.Errorf("%s still has ANTHROPIC_BASE_URL after deactivate", path)
		}
	}
}

// Without a CloudCLI volume the agent's own home is used.
func TestProviderTargetsDefaultToHome(t *testing.T) {
	srv, _ := newTestServer(t)
	targets := srv.resolveTargets()
	if !strings.HasSuffix(targets[provider.AgentClaude], ".claude/settings.json") &&
		!strings.HasSuffix(targets[provider.AgentClaude], `.claude\settings.json`) {
		t.Errorf("default claude target = %q", targets[provider.AgentClaude])
	}
	if strings.Contains(targets[provider.AgentClaude], "cloudcli") {
		t.Error("default target unexpectedly inside a volume")
	}
}

// An explicit per-agent override wins over every derived path.
func TestProviderTargetsExplicitOverrideWins(t *testing.T) {
	srv, _ := newTestServer(t)
	volume := t.TempDir()
	if err := os.MkdirAll(filepath.Join(volume, "home", ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	override := filepath.Join(t.TempDir(), "custom", "settings.json")
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume":  volume,
		"providerTargets": map[string]string{"claude": override},
		"allowWrites":     true,
		"confirm":         true,
	})
	if got := srv.resolveTargets()[provider.AgentClaude]; got != override {
		t.Errorf("override ignored: %q", got)
	}
}

// CloudCLI & Paseo launch Claude with CLAUDE_CONFIG_DIR=<cloudHome>/.claude and
// Codex with CODEX_HOME=<cloudHome>/.codex, while the standard terminal reads
// ~/.claude.json and ~/.codex/config.toml. mcpTargets must keep the home path
// as the primary target and mirror every cloudcli config path in ExtraPaths.
func TestMCPTargetsMirrorCloudcliLayouts(t *testing.T) {
	srv, _ := newTestServer(t)
	volume := t.TempDir()
	if err := os.MkdirAll(filepath.Join(volume, "home", ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(volume, "home", ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	})

	targets := srv.mcpTargets()
	byAgent := map[string]struct {
		config string
		extras []string
	}{}
	for _, tg := range targets {
		byAgent[tg.ID] = struct {
			config string
			extras []string
		}{tg.ConfigPath, tg.ExtraPaths}
	}

	cloudHome := filepath.Join(volume, "home")
	claude := byAgent["claude"]
	if claude.config != filepath.Join(agentHomeDir(), ".claude.json") {
		t.Errorf("claude primary = %q", claude.config)
	}
	for _, want := range []string{
		filepath.Join(cloudHome, ".claude.json"),
		filepath.Join(cloudHome, ".claude", ".claude.json"),
	} {
		if !slicesContains(claude.extras, want) {
			t.Errorf("claude extras missing %q: %v", want, claude.extras)
		}
	}
	codex := byAgent["codex"]
	if codex.config != filepath.Join(agentHomeDir(), ".codex", "config.toml") {
		t.Errorf("codex primary = %q", codex.config)
	}
	if !slicesContains(codex.extras, filepath.Join(cloudHome, ".codex", "config.toml")) {
		t.Errorf("codex extras missing cloudcli CODEX_HOME path: %v", codex.extras)
	}
}

func slicesContains(list []string, needle string) bool {
	for _, item := range list {
		if item == needle {
			return true
		}
	}
	return false
}

func TestActiveProviderEditReappliesTransactionally(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	target := filepath.Join(t.TempDir(), "opencode.json")
	original := []byte(`{"keep":"yes"}`)
	if err := os.WriteFile(target, original, 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"providerTargets": map[string]string{"opencode": target},
		"allowWrites":     true,
		"confirm":         true,
	})
	save := func(baseURL, model, key string, want int) map[string]any {
		t.Helper()
		code, body := do(t, srv, http.MethodPut, "/providers/gw", map[string]any{
			"id": "gw", "label": "Gateway", "kind": "openai", "baseUrl": baseURL,
			"model": model, "agents": []string{"opencode"}, "apiKey": key, "confirm": true,
		})
		if code != want {
			t.Fatalf("save = %d, want %d: %v", code, want, body)
		}
		return body
	}
	save("https://old.example.com/v1", "old-model", "synthetic-old-key", http.StatusOK)
	if _, err := srv.applyProvider(t.Context(), "gw", "opencode", ""); err != nil {
		t.Fatalf("activate: %v", err)
	}
	activated, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(activated), "old-model") || !strings.Contains(string(activated), "synthetic-old-key") {
		t.Fatalf("activation did not render profile: %s", activated)
	}

	body := save("https://new.example.com/v1", "new-model", "synthetic-new-key", http.StatusOK)
	if body["reapplied"] != true {
		t.Fatalf("active edit response missing reapplied=true: %v", body)
	}
	updated, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"https://new.example.com/v1", "new-model", "synthetic-new-key"} {
		if !strings.Contains(string(updated), want) {
			t.Errorf("reapplied target missing %q: %s", want, updated)
		}
	}
	cfg := srv.Settings()
	if cfg.ActiveByAgent["opencode"] != "gw" {
		t.Fatalf("active mapping changed: %v", cfg.ActiveByAgent)
	}
	profile, ok := findProfile(cfg, "gw")
	if !ok || profile.Model != "new-model" || profile.BaseURL != "https://new.example.com/v1" {
		t.Fatalf("settings profile not updated: %#v", profile)
	}
	secrets, err := srv.store.LoadProviderSecrets()
	if err != nil || secrets["gw"] != "synthetic-new-key" {
		t.Fatalf("stored secret not updated: %v %v", secrets["gw"], err)
	}
	records, err := srv.store.LoadProviderRecovery()
	if err != nil {
		t.Fatal(err)
	}
	record := records["opencode"]
	if string(record.Files[target].Original) != string(original) {
		t.Fatal("reapply overwrote the pre-activation recovery baseline")
	}
	if record.Files[target].Applied != providerFingerprint(updated) || record.Pending {
		t.Fatal("recovery fingerprint not refreshed after reapply")
	}

	// Editing again without a key keeps the stored credential and baseline.
	save("https://new.example.com/v1", "newer-model", "", http.StatusOK)
	final, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(final), "newer-model") || !strings.Contains(string(final), "synthetic-new-key") {
		t.Fatalf("keyless edit lost model or key: %s", final)
	}
	records, _ = srv.store.LoadProviderRecovery()
	if string(records["opencode"].Files[target].Original) != string(original) {
		t.Fatal("second reapply overwrote the pre-activation recovery baseline")
	}
}

func TestActiveProviderEditRollbackKeepsOriginalBaseline(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	target := filepath.Join(dir, "config.json")
	original := []byte(`{"workspacesRoot":"/data/lwt/works","keep":true}`)
	if err := os.WriteFile(target, original, 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"providerTargets": map[string]string{"dsh": target},
		"allowWrites":     true,
		"confirm":         true,
	})
	code, body := do(t, srv, http.MethodPut, "/providers/dsh-gw", map[string]any{
		"id": "dsh-gw", "kind": "openai", "baseUrl": "https://old.example.com/v1",
		"model": "old-model", "agents": []string{"dsh"}, "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "dsh-gw", "dsh", ""); err != nil {
		t.Fatalf("activate: %v", err)
	}
	activated, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	// An invalid sibling secrets.json makes the credential write fail after the
	// main config has already been rendered.
	if err := os.WriteFile(filepath.Join(dir, "secrets.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, body = do(t, srv, http.MethodPut, "/providers/dsh-gw", map[string]any{
		"id": "dsh-gw", "kind": "openai", "baseUrl": "https://new.example.com/v1",
		"model": "new-model", "agents": []string{"dsh"},
		"apiKey": "synthetic-new-key", "confirm": true,
	})
	if code != http.StatusConflict || body["code"] != "REAPPLY_FAILED" {
		t.Fatalf("failed reapply = %d: %v", code, body)
	}
	current, err := os.ReadFile(target)
	if err != nil || string(current) != string(activated) {
		t.Fatalf("failed reapply did not restore target config: %v %s", err, current)
	}
	cfg := srv.Settings()
	profile, _ := findProfile(cfg, "dsh-gw")
	if cfg.ActiveByAgent["dsh"] != "dsh-gw" || profile.Model != "old-model" {
		t.Fatalf("failed reapply changed settings: active=%v profile=%#v", cfg.ActiveByAgent, profile)
	}
	secrets, _ := srv.store.LoadProviderSecrets()
	if secrets["dsh-gw"] != "" {
		t.Fatalf("failed reapply left the new secret behind: %q", secrets["dsh-gw"])
	}
	records, err := srv.store.LoadProviderRecovery()
	if err != nil {
		t.Fatal(err)
	}
	record := records["dsh"]
	if record.Pending || string(record.Files[target].Original) != string(original) ||
		record.Files[target].Applied != providerFingerprint(activated) {
		t.Fatalf("failed reapply corrupted recovery baseline: %#v", record)
	}
}

func TestProviderTestAgyUsesGeminiProbePathAndHeader(t *testing.T) {
	for _, status := range []int{http.StatusOK, http.StatusNotFound} {
		var gotPath, gotKey, gotAuth string
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotPath = r.URL.Path
			gotKey = r.Header.Get("x-goog-api-key")
			gotAuth = r.Header.Get("Authorization")
			w.WriteHeader(status)
		}))
		srv, _ := newTestServer(t)
		_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
		code, saveBody := do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
			"id": "agy-gw", "type": "custom", "baseUrl": upstream.URL + "/v1",
			"model": "gemini-2.5-pro", "agents": []string{"agy"},
			"apiKey": "synthetic-agy-key", "confirm": true,
		})
		if code != http.StatusOK {
			upstream.Close()
			t.Fatalf("save agy = %d: %v", code, saveBody)
		}
		code, body := do(t, srv, http.MethodPost, "/providers/agy-gw/test", nil)
		upstream.Close()
		if code != http.StatusOK {
			t.Fatalf("test agy = %d: %v", code, body)
		}
		if gotPath != "/v1beta/models" || gotKey != "synthetic-agy-key" || gotAuth != "" {
			t.Fatalf("agy probe path=%q key=%q auth=%q", gotPath, gotKey, gotAuth)
		}
		if status == http.StatusOK {
			if body["ok"] != true {
				t.Errorf("200 probe reported failure: %v", body)
			}
		} else {
			message, _ := body["message"].(string)
			if body["ok"] != false || !strings.Contains(message, "/v1beta/models") || !strings.Contains(message, "404") {
				t.Errorf("404 probe misreported: %v", body)
			}
		}
	}
}

func TestAgyEnvAndSettingsNormalizeBaseURLIdentically(t *testing.T) {
	home := t.TempDir()
	settingsPath := filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
	var firstEnv, firstSettings string
	for i, base := range []string{"https://api.example.com/v1", "https://api.example.com"} {
		profile := store.ProviderProfile{
			ID: "agy-gw", Type: "custom", BaseURL: base, Model: "gemini-2.5-pro",
			Label: "Gemini", Agents: []string{"agy"},
		}
		rendered, err := provider.Render(provider.AgentAgy, toProviderProfile(profile), "synthetic-agy-key", nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := applyAgyEnv([]string{settingsPath}, profile, "synthetic-agy-key"); err != nil {
			t.Fatal(err)
		}
		envRaw, err := os.ReadFile(filepath.Join(filepath.Dir(settingsPath), "env.sh"))
		if err != nil {
			t.Fatal(err)
		}
		envText := string(envRaw)
		if !strings.Contains(envText, "export GOOGLE_GEMINI_BASE_URL='https://api.example.com'") ||
			strings.Contains(envText, "/v1") {
			t.Errorf("base %q env.sh = %s", base, envText)
		}
		if i == 0 {
			firstEnv, firstSettings = envText, string(rendered)
		} else if envText != firstEnv || string(rendered) != firstSettings {
			t.Errorf("base %q produced different config than /v1 form", base)
		}
	}
}

func TestAgentConfigFileReadWriteAndAllowlist(t *testing.T) {
	srv, _ := newTestServer(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})

	claudePath := filepath.Join(home, ".claude", "settings.json")

	// GET returns the whitelist and the default active file.
	code, body := do(t, srv, http.MethodGet, "/agents/claude/config-file", nil)
	if code != http.StatusOK {
		t.Fatalf("get config-file = %d: %v", code, body)
	}
	files, _ := body["files"].([]any)
	if len(files) == 0 {
		t.Fatal("config-file returned no whitelisted files")
	}
	foundClaude := false
	for _, f := range files {
		m, _ := f.(map[string]any)
		if m["path"] == claudePath {
			foundClaude = true
			if m["format"] != "json" {
				t.Errorf("claude format = %v, want json", m["format"])
			}
		}
	}
	if !foundClaude {
		t.Fatalf("whitelist %v missing %q", files, claudePath)
	}

	// PUT without confirm is refused with a typed error.
	code, body = do(t, srv, http.MethodPut, "/agents/claude/config-file", map[string]any{
		"path":    claudePath,
		"content": `{"a":1}`,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("put without confirm = %d: %v", code, body)
	}
	if body["code"] != "CONFIRM_REQUIRED" {
		t.Errorf("code = %v, want CONFIRM_REQUIRED", body["code"])
	}

	// A path outside the whitelist is rejected with 403.
	code, body = do(t, srv, http.MethodPut, "/agents/claude/config-file", map[string]any{
		"path":    filepath.Join(home, ".claude", "not-allowed.json"),
		"content": `{"a":1}`,
		"confirm": true,
	})
	if code != http.StatusForbidden {
		t.Fatalf("put outside allowlist = %d: %v", code, body)
	}
	if body["code"] != "PATH_NOT_ALLOWED" {
		t.Errorf("code = %v, want PATH_NOT_ALLOWED", body["code"])
	}

	// Invalid JSON for a json target is rejected.
	code, body = do(t, srv, http.MethodPut, "/agents/claude/config-file", map[string]any{
		"path":    claudePath,
		"content": `{not json`,
		"confirm": true,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("put invalid json = %d: %v", code, body)
	}
	if body["code"] != "INVALID_JSON" {
		t.Errorf("code = %v, want INVALID_JSON", body["code"])
	}

	// Valid JSON is written and can be read back.
	content := `{"model":"test-model"}`
	code, body = do(t, srv, http.MethodPut, "/agents/claude/config-file", map[string]any{
		"path":    claudePath,
		"content": content,
		"confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("put valid json = %d: %v", code, body)
	}
	if body["path"] != claudePath {
		t.Errorf("put path = %v, want %q", body["path"], claudePath)
	}
	written, err := os.ReadFile(claudePath)
	if err != nil {
		t.Fatalf("config not written: %v", err)
	}
	if string(written) != content {
		t.Errorf("written = %q, want %q", string(written), content)
	}

	code, body = do(t, srv, http.MethodGet, "/agents/claude/config-file?path="+claudePath, nil)
	if code != http.StatusOK {
		t.Fatalf("read back config-file = %d: %v", code, body)
	}
	if body["exists"] != true {
		t.Errorf("exists = %v, want true", body["exists"])
	}
	if body["content"] != content {
		t.Errorf("content = %q, want %q", body["content"], content)
	}
}

func TestAgyActiveSaveAfterExternalSettingsDriftPreservesFields(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	target := filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte(`{"theme":"dark","keep":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	code, body := do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "label": "Gemini", "type": "custom",
		"baseUrl": "https://old.example.com/v1", "model": "old-model",
		"agents": []string{"agy"}, "apiKey": "synthetic-agy-old-key", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save agy provider = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "agy-gw", "agy", ""); err != nil {
		t.Fatalf("activate agy: %v", err)
	}
	// Simulate the agy CLI or an operator rewriting unrelated fields.
	drifted := map[string]any{
		"theme":         "light",
		"keep":          true,
		"modelProvider": "gemini",
		"model":         "Gemini",
		"customModelsConfig": map[string]any{
			"customModels": []any{
				map[string]any{"modelName": "gemini-api://old.example.com/models/old-model", "label": "Gemini"},
			},
		},
		"lastUsedModel": "gemini-3-pro",
		"cliVersion":    "9.9.9",
	}
	raw, _ := json.MarshalIndent(drifted, "", "    ")
	raw = append(raw, '\n')
	if err := os.WriteFile(target, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	code, body = do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "label": "Gemini", "type": "custom",
		"baseUrl": "https://new.example.com/v1", "model": "new-model",
		"agents": []string{"agy"}, "apiKey": "synthetic-agy-new-key", "confirm": true,
	})
	if code != http.StatusOK || body["reapplied"] != true {
		t.Fatalf("active save after drift = %d: %v", code, body)
	}
	updated, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	text := string(updated)
	for _, want := range []string{
		"gemini-api://new.example.com/models/new-model",
		"\"lastUsedModel\"", "\"cliVersion\"", "\"theme\": \"light\"", "\"keep\": true",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("re-applied agy settings missing %q: %s", want, text)
		}
	}
	records, err := srv.store.LoadProviderRecovery()
	if err != nil {
		t.Fatal(err)
	}
	record := records["agy"]
	if record.Files[target].Applied != providerFingerprint(updated) || record.Pending {
		t.Fatal("agy recovery fingerprint not refreshed after drift-aware reapply")
	}
	if string(record.Files[target].Original) != `{"theme":"dark","keep":true}` {
		t.Fatal("drift-aware reapply overwrote the pre-activation baseline")
	}

	// A later out-of-band edit must not lock deactivation either, and unrelated
	// fields must survive the managed-field reversion.
	post, _ := os.ReadFile(target)
	var doc map[string]any
	if err := json.Unmarshal(post, &doc); err != nil {
		t.Fatal(err)
	}
	doc["laterExternalField"] = "kept"
	post, _ = json.MarshalIndent(doc, "", "  ")
	if err := os.WriteFile(target, post, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.deactivateProvider(t.Context(), "agy-gw"); err != nil {
		t.Fatalf("deactivate after drift: %v", err)
	}
	restored, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	var finalDoc map[string]any
	if err := json.Unmarshal(restored, &finalDoc); err != nil {
		t.Fatalf("restored settings invalid JSON: %v\n%s", err, restored)
	}
	if finalDoc["laterExternalField"] != "kept" || finalDoc["theme"] != "light" || finalDoc["keep"] != true {
		t.Errorf("external fields lost on deactivate: %v", finalDoc)
	}
	if _, ok := finalDoc["customModelsConfig"]; ok {
		t.Errorf("managed customModelsConfig survived deactivate: %v", finalDoc)
	}
	if _, ok := finalDoc["modelProvider"]; ok {
		t.Errorf("managed modelProvider survived deactivate: %v", finalDoc)
	}
}

func TestAgentConfigFileSaveKeepsActiveProviderEditableAndDeactivatable(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	target := filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	code, body := do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "label": "Gemini", "type": "custom",
		"baseUrl": "https://old.example.com/v1", "model": "old-model",
		"agents": []string{"agy"}, "apiKey": "synthetic-agy-key", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save agy provider = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "agy-gw", "agy", ""); err != nil {
		t.Fatalf("activate agy: %v", err)
	}
	// Save the same file through AgentHub's config-file editor with an added field.
	edited := map[string]any{
		"modelProvider": "gemini",
		"model":         "Gemini",
		"manualField":   "from-agenthub",
		"customModelsConfig": map[string]any{
			"customModels": []any{
				map[string]any{"modelName": "gemini-api://old.example.com/models/old-model", "label": "Gemini"},
			},
		},
	}
	raw, _ := json.MarshalIndent(edited, "", "  ")
	code, body = do(t, srv, http.MethodPut, "/agents/agy/config-file", map[string]any{
		"path": target, "content": string(raw), "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("config-file save = %d: %v", code, body)
	}
	records, err := srv.store.LoadProviderRecovery()
	if err != nil {
		t.Fatal(err)
	}
	if records["agy"].Files[target].Applied != providerFingerprint(raw) {
		t.Fatal("config-file save did not refresh recovery fingerprint")
	}

	code, body = do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "label": "Gemini", "type": "custom",
		"baseUrl": "https://new.example.com/v1", "model": "new-model",
		"agents": []string{"agy"}, "apiKey": "", "confirm": true,
	})
	if code != http.StatusOK || body["reapplied"] != true {
		t.Fatalf("active save after config-file edit = %d: %v", code, body)
	}
	updated, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(updated), "from-agenthub") || !strings.Contains(string(updated), "models/new-model") {
		t.Fatalf("reapply after config-file edit lost data: %s", updated)
	}
	if _, err := srv.deactivateProvider(t.Context(), "agy-gw"); err != nil {
		t.Fatalf("deactivate after config-file edit: %v", err)
	}
	if srv.Settings().ActiveByAgent["agy"] != "" {
		t.Fatal("active mapping not cleared after deactivate")
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		final, readErr := os.ReadFile(target)
		t.Fatalf("deactivate did not restore the pre-activation baseline: err=%v content=%s", readErr, final)
	}
}

func TestAgyInvalidJSONDriftFailsClearlyAndRollsBack(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	target := filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	code, body := do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "label": "Gemini", "type": "custom",
		"baseUrl": "https://old.example.com/v1", "model": "old-model",
		"agents": []string{"agy"}, "apiKey": "synthetic-agy-old-key", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save agy provider = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "agy-gw", "agy", ""); err != nil {
		t.Fatalf("activate agy: %v", err)
	}
	broken := []byte("{broken json")
	if err := os.WriteFile(target, broken, 0o600); err != nil {
		t.Fatal(err)
	}
	code, body = do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "label": "Gemini", "type": "custom",
		"baseUrl": "https://new.example.com/v1", "model": "new-model",
		"agents": []string{"agy"}, "apiKey": "synthetic-agy-new-key", "confirm": true,
	})
	if code != http.StatusConflict || body["code"] != "REAPPLY_FAILED" {
		t.Fatalf("save with corrupt config = %d: %v", code, body)
	}
	message, _ := body["error"].(string)
	if !strings.Contains(message, "not valid JSON") || !strings.Contains(message, target) {
		t.Errorf("invalid JSON error not actionable: %q", message)
	}
	still, err := os.ReadFile(target)
	if err != nil || string(still) != string(broken) {
		t.Fatalf("corrupt config was not preserved for repair: %v %q", err, still)
	}
	cfg := srv.Settings()
	profile, _ := findProfile(cfg, "agy-gw")
	if cfg.ActiveByAgent["agy"] != "agy-gw" || profile.BaseURL != "https://old.example.com/v1" || profile.Model != "old-model" {
		t.Fatalf("failed save changed settings: active=%v profile=%#v", cfg.ActiveByAgent, profile)
	}
	secrets, _ := srv.store.LoadProviderSecrets()
	if secrets["agy-gw"] != "synthetic-agy-old-key" {
		t.Fatalf("failed save left the new secret behind: %q", secrets["agy-gw"])
	}
	records, err := srv.store.LoadProviderRecovery()
	if err != nil {
		t.Fatal(err)
	}
	if records["agy"].Pending {
		t.Fatal("failed save left recovery pending")
	}
	if _, err := srv.deactivateProvider(t.Context(), "agy-gw"); err == nil || !strings.Contains(err.Error(), "not valid JSON") {
		t.Fatalf("deactivate with corrupt config error = %v", err)
	}
	records, _ = srv.store.LoadProviderRecovery()
	if records["agy"].Pending || srv.Settings().ActiveByAgent["agy"] != "agy-gw" {
		t.Fatal("failed deactivate corrupted active state or left recovery pending")
	}
}

func TestCodexDeactivateRestoresAuthAndBlocksNativeLoginDrift(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	authPath := filepath.Join(home, ".codex", "auth.json")
	if err := os.MkdirAll(filepath.Dir(authPath), 0o700); err != nil {
		t.Fatal(err)
	}
	original := []byte(`{"tokens":{"access_token":"synthetic-token"},"last_refresh":"keep"}`)
	if err := os.WriteFile(authPath, original, 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	if code, body := do(t, srv, http.MethodPut, "/providers/cx", map[string]any{
		"id": "cx", "kind": "openai", "baseUrl": "https://example.com/v1", "model": "m",
		"agents": []string{"codex"}, "apiKey": "synthetic-codex-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "cx", "codex", ""); err != nil {
		t.Fatal(err)
	}
	active, _ := os.ReadFile(authPath)
	if !strings.Contains(string(active), "synthetic-codex-key") || !strings.Contains(string(active), "synthetic-token") {
		t.Fatalf("activation did not inject key or dropped tokens: %s", active)
	}
	if _, err := srv.deactivateProvider(t.Context(), "cx"); err != nil {
		t.Fatal(err)
	}
	restored, _ := os.ReadFile(authPath)
	if string(restored) != string(original) {
		t.Fatalf("deactivate did not restore auth.json: %s", restored)
	}
	if _, err := srv.applyProvider(t.Context(), "cx", "codex", ""); err != nil {
		t.Fatal(err)
	}
	newLogin := []byte(`{"tokens":{"access_token":"fresh-login"},"OPENAI_API_KEY":"synthetic-codex-key"}`)
	if err := os.WriteFile(authPath, newLogin, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.deactivateProvider(t.Context(), "cx"); err == nil || !strings.Contains(err.Error(), "codex auth.json changed") {
		t.Fatalf("deactivate after native login err = %v", err)
	}
	after, _ := os.ReadFile(authPath)
	if string(after) != string(newLogin) {
		t.Fatal("drift deactivate overwrote the new auth.json")
	}
}

func TestAgyDeactivateRemovesEnvAndSourceBlocks(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	rcPath := filepath.Join(home, ".bashrc")
	originalRC := []byte("# user shell config\nexport KEEP=1\n")
	if err := os.WriteFile(rcPath, originalRC, 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	if code, body := do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "kind": "openai", "baseUrl": "https://example.com", "model": "m",
		"agents": []string{"agy"}, "apiKey": "synthetic-agy-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "agy-gw", "agy", ""); err != nil {
		t.Fatal(err)
	}
	envPath := filepath.Join(home, ".gemini", "antigravity-cli", "env.sh")
	if raw, err := os.ReadFile(envPath); err != nil || !strings.Contains(string(raw), "GEMINI_API_KEY") {
		t.Fatalf("env.sh not written: %v %s", err, raw)
	}
	if raw, _ := os.ReadFile(rcPath); !strings.Contains(string(raw), agyEnvBlockStart) {
		t.Fatal("source block not added to .bashrc")
	}
	if _, err := srv.deactivateProvider(t.Context(), "agy-gw"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(envPath); !os.IsNotExist(err) {
		t.Fatalf("env.sh survived deactivate: %v", err)
	}
	rc, _ := os.ReadFile(rcPath)
	if string(rc) != string(originalRC) {
		t.Fatalf(".bashrc not restored: %q", rc)
	}
}

func TestCmdcNativeLoginDriftBlocksDeactivate(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	auth := cmdcAuthPath()
	if err := os.MkdirAll(filepath.Dir(auth), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(auth, []byte(`{"apiKey":"baseline-key"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	if code, body := do(t, srv, http.MethodPut, "/providers/official", map[string]any{
		"id": "official", "type": "official_api_key", "agents": []string{"cmdc"},
		"apiKey": "synthetic-official-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "official", "cmdc", ""); err != nil {
		t.Fatal(err)
	}
	newLogin := []byte(`{"apiKey":"fresh-native-login"}`)
	if err := os.WriteFile(auth, newLogin, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.deactivateProvider(t.Context(), "official"); err == nil || !strings.Contains(err.Error(), "native cmdc login changed") {
		t.Fatalf("deactivate after native cmdc login err = %v", err)
	}
	if raw, _ := os.ReadFile(auth); string(raw) != string(newLogin) {
		t.Fatal("drift deactivate overwrote fresh cmdc login")
	}
}

func TestClaudeLegacyDeactivateCleansManagedSettings(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	settings := filepath.Join(home, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(settings), 0o700); err != nil {
		t.Fatal(err)
	}
	legacy := []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://example.com","ANTHROPIC_AUTH_TOKEN":"synthetic-gw-key","KEEP":"yes"},"theme":"dark"}`)
	if err := os.WriteFile(settings, legacy, 0o600); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	if code, body := do(t, srv, http.MethodPut, "/providers/gw", map[string]any{
		"id": "gw", "kind": "anthropic", "baseUrl": "https://example.com/v1", "model": "m",
		"agents": []string{"claude"}, "apiKey": "synthetic-gw-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save = %d: %v", code, body)
	}
	cfg := srv.Settings()
	cfg.ActiveByAgent = map[string]string{"claude": "gw"}
	if err := srv.store.SaveSettings(cfg); err != nil {
		t.Fatal(err)
	}
	srv.mu.Lock()
	srv.settings = cfg
	srv.mu.Unlock()
	if _, err := srv.deactivateProvider(t.Context(), "gw"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(settings)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "ANTHROPIC_BASE_URL") || strings.Contains(string(raw), "ANTHROPIC_AUTH_TOKEN") || strings.Contains(string(raw), "synthetic-gw-key") {
		t.Fatalf("legacy managed fields survived deactivate: %s", raw)
	}
	if !strings.Contains(string(raw), `"KEEP": "yes"`) || !strings.Contains(string(raw), `"theme": "dark"`) {
		t.Fatalf("user fields lost: %s", raw)
	}
}

func TestReconcileActiveProviderMirrorsClaudePreservesHooksAndHealsEnv(t *testing.T) {
	home := t.TempDir()
	volume := t.TempDir()
	cloudClaude := filepath.Join(volume, "home", ".claude")
	opClaude := filepath.Join(home, ".claude")
	if err := os.MkdirAll(cloudClaude, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(opClaude, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("LWT_VOLUME_CLOUDCLI", volume)
	if err := os.WriteFile(filepath.Join(opClaude, "CLAUDE.md"), []byte("# op prompt\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(opClaude, "settings.json"), []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	srv, _ := newTestServer(t)
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("config = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPut, "/providers/gw-claude", map[string]any{
		"id": "gw-claude", "kind": "anthropic", "baseUrl": "http://127.0.0.1:18096/v1",
		"model": "stable-code-latest", "agents": []string{"claude"},
		"apiKey": "synthetic-reconcile-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save provider = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "gw-claude", "claude", ""); err != nil {
		t.Fatalf("activate = %v", err)
	}

	// Simulate an external hook installer rewriting cloudcli settings.json and dropping env.
	cloudSettings := filepath.Join(cloudClaude, "settings.json")
	hooksOnly := []byte(`{
  "hooks": {
    "Notification": [{"matcher":"","hooks":[{"type":"command","command":"paseo hooks claude Notification","timeout":10}]}],
    "SessionStart": [{"hooks":[{"type":"command","command":"ORCA_HOOK=1 true"}]}]
  }
}
`)
	if err := os.WriteFile(cloudSettings, hooksOnly, 0o600); err != nil {
		t.Fatal(err)
	}
	recBefore, err := srv.store.LoadProviderRecovery()
	if err != nil {
		t.Fatal(err)
	}
	origBefore := string(recBefore["claude"].Files[cloudSettings].Original)

	// Reconcile via HTTP endpoint.
	code, body := do(t, srv, http.MethodPost, "/providers/reconcile", nil)
	if code != http.StatusOK || body["ok"] != true {
		t.Fatalf("reconcile = %d: %v", code, body)
	}

	repairedRaw, err := os.ReadFile(cloudSettings)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(repairedRaw, &doc); err != nil {
		t.Fatalf("repaired JSON invalid: %v", err)
	}
	envMap, _ := doc["env"].(map[string]any)
	if envMap["ANTHROPIC_BASE_URL"] != "http://127.0.0.1:18096" {
		t.Fatalf("base URL not restored: %v", envMap)
	}
	if envMap["ANTHROPIC_MODEL"] != "stable-code-latest" {
		t.Fatalf("model not restored: %v", envMap)
	}
	if envMap["ANTHROPIC_AUTH_TOKEN"] != "synthetic-reconcile-key" {
		t.Fatalf("auth token not restored")
	}
	if !strings.Contains(string(repairedRaw), "paseo hooks claude Notification") || !strings.Contains(string(repairedRaw), "ORCA_HOOK=1 true") {
		t.Fatalf("existing hooks were dropped: %s", repairedRaw)
	}
	if _, err := os.Lstat(filepath.Join(cloudClaude, "CLAUDE.md")); err != nil {
		t.Fatalf("expected CLAUDE.md link in mirror dir: %v", err)
	}
	recAfter, err := srv.store.LoadProviderRecovery()
	if err != nil {
		t.Fatal(err)
	}
	if string(recAfter["claude"].Files[cloudSettings].Original) != origBefore {
		t.Fatalf("reconcile mutated Original recovery snapshot")
	}
	if recAfter["claude"].Files[cloudSettings].Applied != providerFingerprint(repairedRaw) {
		t.Fatalf("reconcile did not update Applied fingerprint")
	}

	// Second reconcile must be a zero-write no-op.
	second := srv.ReconcileActiveProviderMirrors()
	if len(second.Repaired) != 0 || len(second.Errors) != 0 {
		t.Fatalf("expected idempotent no-op, got %+v", second)
	}

	// Corrupt JSON must not be blindly overwritten.
	if err := os.WriteFile(cloudSettings, []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	corruptRes := srv.ReconcileActiveProviderMirrors()
	if len(corruptRes.Errors) == 0 {
		t.Fatalf("expected error on corrupt settings.json, got %+v", corruptRes)
	}
	if got, _ := os.ReadFile(cloudSettings); string(got) != "{corrupt" {
		t.Fatalf("corrupt settings.json was overwritten: %s", got)
	}

	// Pending recovery must skip repair.
	if err := os.WriteFile(cloudSettings, hooksOnly, 0o600); err != nil {
		t.Fatal(err)
	}
	pendingRec := recAfter["claude"]
	pendingRec.Pending = true
	recAfter["claude"] = pendingRec
	if err := srv.store.SaveProviderRecovery(recAfter); err != nil {
		t.Fatal(err)
	}
	pendingRes := srv.ReconcileActiveProviderMirrors()
	if len(pendingRes.Repaired) != 0 || len(pendingRes.Skipped) == 0 {
		t.Fatalf("expected pending recovery to be skipped, got %+v", pendingRes)
	}
}

func TestSyncCloudcliMirrorsAutoDetectsVolume(t *testing.T) {
	volume := t.TempDir()
	if err := os.MkdirAll(filepath.Join(volume, "home", ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	srv, _ := newTestServer(t)
	t.Setenv("LWT_VOLUME_CLOUDCLI", volume)
	res, err := srv.syncCloudcliMirrors(t.Context(), func(int, string) {})
	if err != nil {
		t.Fatalf("syncCloudcliMirrors should auto-detect LWT_VOLUME_CLOUDCLI, got err=%v", err)
	}
	if _, ok := res.(map[string]any); !ok {
		t.Fatalf("unexpected result: %#v", res)
	}
}

func TestReconcileActiveProviderMirrorsOpenCodeCodexAndLinks(t *testing.T) {
	home := t.TempDir()
	volume := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("LWT_VOLUME_CLOUDCLI", volume)

	opCodex := filepath.Join(home, ".codex")
	cloudCodex := filepath.Join(volume, "home", ".codex")
	cloudCodexSys := filepath.Join(cloudCodex, "skills", ".system")
	cloudOpencode := filepath.Join(volume, "home", ".config", "opencode")
	for _, dir := range []string{opCodex, cloudCodexSys, cloudOpencode} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(opCodex, "AGENTS.md"), []byte("# agents\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv, root := newTestServer(t)
	t.Setenv("LWT_VOLUME_CLOUDCLI", volume)
	skillDir := filepath.Join(root, "skills", "demo-skill")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("config = %d: %v", code, body)
	}

	// OpenCode profile drift repair must preserve unmanaged providers.
	if code, body := do(t, srv, http.MethodPut, "/providers/oc-gw", map[string]any{
		"id": "oc-gw", "kind": "openai", "baseUrl": "http://127.0.0.1:18096/v1",
		"model": "m-new", "agents": []string{"opencode"}, "apiKey": "synthetic-oc-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save opencode = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "oc-gw", "opencode", ""); err != nil {
		t.Fatalf("apply opencode = %v", err)
	}
	cloudOcPath := filepath.Join(cloudOpencode, "opencode.json")
	driftedOc := []byte(`{"provider":{"keep-me":{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"https://keep.example/v1"}}}}`)
	if err := os.WriteFile(cloudOcPath, driftedOc, 0o600); err != nil {
		t.Fatal(err)
	}

	// Codex profile drift repair must preserve MCP sections.
	if code, body := do(t, srv, http.MethodPut, "/providers/cx-gw", map[string]any{
		"id": "cx-gw", "kind": "openai", "baseUrl": "http://127.0.0.1:18096/v1",
		"model": "m-codex", "agents": []string{"codex"}, "apiKey": "synthetic-cx-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save codex = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "cx-gw", "codex", ""); err != nil {
		t.Fatalf("apply codex = %v", err)
	}
	cloudCxPath := filepath.Join(cloudCodex, "config.toml")
	driftedCx := []byte("[mcp_servers.demo]\ncommand = \"echo\"\n")
	if err := os.WriteFile(cloudCxPath, driftedCx, 0o600); err != nil {
		t.Fatal(err)
	}

	res := srv.ReconcileActiveProviderMirrors()
	if len(res.Errors) != 0 {
		t.Fatalf("unexpected reconcile errors: %+v", res)
	}
	ocRaw, _ := os.ReadFile(cloudOcPath)
	if !strings.Contains(string(ocRaw), `"oc-gw"`) || !strings.Contains(string(ocRaw), `"keep-me"`) {
		t.Fatalf("opencode reconcile failed or dropped user provider: %s", ocRaw)
	}
	cxRaw, _ := os.ReadFile(cloudCxPath)
	if !strings.Contains(string(cxRaw), `[model_providers.cx-gw]`) || !strings.Contains(string(cxRaw), `[mcp_servers.demo]`) {
		t.Fatalf("codex reconcile failed or dropped MCP section: %s", cxRaw)
	}
	if _, err := os.Lstat(filepath.Join(cloudCodex, "AGENTS.md")); err != nil {
		t.Fatalf("codex AGENTS.md link missing: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(cloudOpencode, "skills")); err != nil {
		t.Fatalf("opencode skills link missing: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(cloudCodex, "skills", "demo-skill")); err != nil {
		t.Fatalf("codex per-skill link missing: %v", err)
	}
	if _, err := os.Stat(cloudCodexSys); err != nil {
		t.Fatalf("codex .system dir must be preserved: %v", err)
	}
	// Idempotent no-op check.
	second := srv.ReconcileActiveProviderMirrors()
	if len(second.Repaired) != 0 || len(second.Linked) != 0 || len(second.Errors) != 0 {
		t.Fatalf("second reconcile not idempotent: %+v", second)
	}
}

func TestReconcileActiveProviderMirrorsAllRemainingAgentsAndSecrets(t *testing.T) {
	home := t.TempDir()
	dshVol := t.TempDir()
	cloudVol := t.TempDir()
	t.Setenv("HOME", home)
	srv, _ := newTestServer(t)
	t.Setenv("LWT_VOLUME_DSH", dshVol)
	t.Setenv("LWT_VOLUME_CLOUDCLI", cloudVol)
	if err := os.MkdirAll(filepath.Join(cloudVol, "home"), 0o700); err != nil {
		t.Fatal(err)
	}
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": cloudVol, "allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("config = %d: %v", code, body)
	}

	// 1. agy custom mode: settings.json preserves user prefs + env.sh healed.
	if code, body := do(t, srv, http.MethodPut, "/providers/agy-gw", map[string]any{
		"id": "agy-gw", "label": "AGY GW", "kind": "openai", "type": "custom",
		"baseUrl": "http://127.0.0.1:18096/v1", "model": "stable-code-latest",
		"agents": []string{"agy"}, "apiKey": "synthetic-agy-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save agy = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "agy-gw", "agy", ""); err != nil {
		t.Fatalf("apply agy = %v", err)
	}
	agySettings := filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
	agyEnv := filepath.Join(home, ".gemini", "antigravity-cli", "env.sh")
	if err := os.WriteFile(agySettings, []byte(`{"permissions":{"allow":["read"]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(agyEnv)

	// 2. cmdc official auth.json drift healed.
	if code, body := do(t, srv, http.MethodPut, "/providers/cmdc-off", map[string]any{
		"id": "cmdc-off", "type": "official_api_key", "kind": "anthropic",
		"agents": []string{"cmdc"}, "apiKey": "synthetic-cmdc-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save cmdc = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "cmdc-off", "cmdc", ""); err != nil {
		t.Fatalf("apply cmdc = %v", err)
	}
	if err := os.WriteFile(cmdcAuthPath(), []byte(`{"apiKey":"stale"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. dsh config.json + secrets.json (preserving bridgeToken) healed.
	if code, body := do(t, srv, http.MethodPut, "/providers/dsh-gw", map[string]any{
		"id": "dsh-gw", "kind": "openai", "baseUrl": "http://127.0.0.1:18096/v1",
		"model": "stable-code-latest", "agents": []string{"dsh"},
		"apiKey": "synthetic-dsh-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save dsh = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "dsh-gw", "dsh", ""); err != nil {
		t.Fatalf("apply dsh = %v", err)
	}
	dshCfg := filepath.Join(dshVol, "config.json")
	dshSec := filepath.Join(dshVol, "secrets.json")
	if err := os.WriteFile(dshCfg, []byte(`{"deepseekBaseUrl":"http://wrong","defaultModel":"x","modelProtocol":"anthropic"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dshSec, []byte(`{"bridgeToken":"keep-bridge","deepseekApiKey":"wrong"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// 4. codex custom companion auth.json healed.
	if code, body := do(t, srv, http.MethodPut, "/providers/cx-k", map[string]any{
		"id": "cx-k", "kind": "openai", "baseUrl": "http://127.0.0.1:18096/v1",
		"model": "m-codex", "agents": []string{"codex"},
		"apiKey": "synthetic-cx-secret", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save codex = %d: %v", code, body)
	}
	if _, err := srv.applyProvider(t.Context(), "cx-k", "codex", ""); err != nil {
		t.Fatalf("apply codex = %v", err)
	}
	rootCodexAuth := filepath.Join(home, ".codex", "auth.json")
	if err := os.WriteFile(rootCodexAuth, []byte(`{"OPENAI_API_KEY":"stale"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	res := srv.ReconcileActiveProviderMirrors()
	if len(res.Errors) != 0 {
		t.Fatalf("unexpected reconcile errors: %+v", res)
	}
	agyRaw, _ := os.ReadFile(agySettings)
	if !strings.Contains(string(agyRaw), `"modelProvider": "gemini"`) || !strings.Contains(string(agyRaw), `"allow"`) {
		t.Fatalf("agy settings not healed or lost permissions: %s", agyRaw)
	}
	agyEnvRaw, err := os.ReadFile(agyEnv)
	if err != nil || !strings.Contains(string(agyEnvRaw), "GEMINI_API_KEY='synthetic-agy-key'") {
		t.Fatalf("agy env.sh not healed: err=%v raw=%s", err, agyEnvRaw)
	}
	cmdcRaw, _ := os.ReadFile(cmdcAuthPath())
	if !strings.Contains(string(cmdcRaw), "synthetic-cmdc-key") {
		t.Fatalf("cmdc auth.json not healed: %s", cmdcRaw)
	}
	dshCfgRaw, _ := os.ReadFile(dshCfg)
	dshSecRaw, _ := os.ReadFile(dshSec)
	if !strings.Contains(string(dshCfgRaw), "http://127.0.0.1:18096/v1") || !strings.Contains(string(dshSecRaw), "synthetic-dsh-key") || !strings.Contains(string(dshSecRaw), "keep-bridge") {
		t.Fatalf("dsh not healed cleanly: cfg=%s sec=%s", dshCfgRaw, dshSecRaw)
	}
	cxAuthRaw, _ := os.ReadFile(rootCodexAuth)
	if !strings.Contains(string(cxAuthRaw), "synthetic-cx-secret") {
		t.Fatalf("codex custom auth.json not healed: %s", cxAuthRaw)
	}

	second := srv.ReconcileActiveProviderMirrors()
	if len(second.Repaired) != 0 || len(second.Errors) != 0 {
		t.Fatalf("expected idempotent second run, got %+v", second)
	}
}

func TestResolveSiblingVolumeIsolationAndSettingsHygiene(t *testing.T) {
	srv, _ := newTestServer(t)
	isolated := t.TempDir()
	t.Setenv("LWT_VOLUMES_ROOT", isolated)
	t.Setenv("LWT_VOLUME_CLOUDCLI", "")
	t.Setenv("LWT_VOLUME_PASEO", "")
	t.Setenv("LWT_VOLUME_ORCA", "")
	if got := srv.resolveSiblingVolume("cloudcli", "LWT_VOLUME_CLOUDCLI", "", false); got != "" {
		t.Fatalf("isolated LWT_VOLUMES_ROOT must not leak host volume, got %q", got)
	}
	vol := filepath.Join(isolated, "cloudcli")
	if err := os.MkdirAll(filepath.Join(vol, "home"), 0o700); err != nil {
		t.Fatal(err)
	}
	if got := srv.resolveSiblingVolumeHome("cloudcli", "LWT_VOLUME_CLOUDCLI"); got != filepath.Join(vol, "home") {
		t.Fatalf("expected isolated cloudcli home, got %q", got)
	}

	large := make([]byte, claudeSettingsWarnBytes+16)
	for i := range large {
		large[i] = ' '
	}
	largePayload := append([]byte(`{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"dup"}]},{"hooks":[{"type":"command","command":"dup"}]}]}}`), large...)
	warns := inspectClaudeSettingsHygiene("/mock/settings.json", largePayload)
	if len(warns) != 2 {
		t.Fatalf("expected size + duplicate hook warnings, got %v", warns)
	}
}
