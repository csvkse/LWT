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
	save("draft", []string{}, "", http.StatusOK)
	save("multi", []string{"cmdc", "dsh"}, "", http.StatusBadRequest)
	if code, body := do(t, srv, http.MethodPost, "/providers/draft/activate", map[string]any{"confirm": true}); code != http.StatusBadRequest {
		t.Fatalf("apply draft = %d: %v", code, body)
	}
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

// CloudCLI launches Claude with CLAUDE_CONFIG_DIR inside its volume. A profile
// written to the operator's home would never be read, so the volume wins.
func TestProviderTargetsPreferCloudcliVolume(t *testing.T) {
	srv, _ := newTestServer(t)
	volume := t.TempDir()
	if err := os.MkdirAll(filepath.Join(volume, "home", ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	})

	targets := srv.resolveTargets()
	want := filepath.Join(volume, "home", ".claude", "settings.json")
	if targets[provider.AgentClaude] != want {
		t.Errorf("claude target = %q, want %q", targets[provider.AgentClaude], want)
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
