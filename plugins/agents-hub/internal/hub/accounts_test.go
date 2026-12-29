package hub

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/agents-hub/internal/store"
)

const accountSentinel = "synthetic-account-sentinel-token-value"

func newAccountTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	srv, _ := newTestServer(t)
	code, body := do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	if code != http.StatusOK {
		t.Fatalf("enable writes = %d: %v", code, body)
	}
	return srv, home
}

func writeCredentialFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func claudeCredential(label string) string {
	return `{"claudeAiOauth":{"accessToken":"` + accountSentinel + `-` + label + `"}}`
}

func codexCredential(label string) string {
	return `{"tokens":{"access_token":"` + accountSentinel + `-` + label + `"}}`
}

func cmdcCredential(label string) string {
	return `{"apiKey":"` + accountSentinel + `-` + label + `"}`
}

func agyCredential(label string) string {
	return `{"token":"` + accountSentinel + `-` + label + `"}`
}

func waitTestJob(t *testing.T, srv *Server, jobID string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		code, body := do(t, srv, http.MethodGet, "/jobs/"+jobID, nil)
		if code != http.StatusOK {
			t.Fatalf("job read = %d: %v", code, body)
		}
		job, _ := body["job"].(map[string]any)
		state, _ := job["state"].(string)
		if state == string(JobSucceeded) || state == string(JobFailed) || state == string(JobCancelled) {
			return job
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("job %s did not finish", jobID)
	return nil
}

func mustSwitch(t *testing.T, srv *Server, id string, force bool) (int, map[string]any, map[string]any) {
	t.Helper()
	code, body := do(t, srv, http.MethodPost, "/accounts/"+id+"/switch", map[string]any{
		"confirm": true, "force": force,
	})
	if code != http.StatusAccepted {
		return code, body, nil
	}
	jobID, _ := body["jobId"].(string)
	if jobID == "" {
		t.Fatalf("switch returned no job id: %v", body)
	}
	return code, body, waitTestJob(t, srv, jobID)
}

func assertNoLeak(t *testing.T, label string, value any) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), accountSentinel) {
		t.Fatalf("%s leaked synthetic credential sentinel: %s", label, string(raw))
	}
}

func TestAccountCaptureActivePermissionsAndNoLeak(t *testing.T) {
	srv, home := newAccountTestServer(t)
	primary := filepath.Join(home, ".claude", ".credentials.json")
	original := claudeCredential("a")
	writeCredentialFile(t, primary, original)

	code, body := do(t, srv, http.MethodPut, "/accounts/personal", map[string]any{
		"agent": "claude", "label": "Personal", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("create account = %d: %v", code, body)
	}
	assertNoLeak(t, "create response", body)

	code, body = do(t, srv, http.MethodPost, "/accounts/personal/capture", map[string]any{
		"confirm": true, "source": "active",
	})
	if code != http.StatusOK {
		t.Fatalf("capture active = %d: %v", code, body)
	}
	if body["adopted"] != true {
		t.Fatalf("capture active adopted = %v, want true", body["adopted"])
	}
	raw, err := os.ReadFile(primary)
	if err != nil || string(raw) != original {
		t.Fatalf("capture modified canonical credential: %q err=%v", string(raw), err)
	}
	stateDir := srv.store.Dir()
	snapshotFile := filepath.Join(stateDir, "account-snapshots", "claude", "personal", ".credentials.json")
	snapBytes, err := os.ReadFile(snapshotFile)
	if err != nil || string(snapBytes) != original {
		t.Fatalf("snapshot bytes = %q err=%v", string(snapBytes), err)
	}
	if runtime.GOOS != "windows" {
		for path, want := range map[string]os.FileMode{
			filepath.Join(stateDir, "accounts.json"):                                            0o600,
			filepath.Join(stateDir, "account-snapshots"):                                        0o700,
			filepath.Join(stateDir, "account-snapshots", "claude"):                              0o700,
			filepath.Join(stateDir, "account-snapshots", "claude", "personal"):                  0o700,
			filepath.Join(stateDir, "account-snapshots", "claude", "personal", "manifest.json"): 0o600,
			snapshotFile: 0o600,
		} {
			info, err := os.Stat(path)
			if err != nil {
				t.Fatalf("stat %s: %v", path, err)
			}
			if info.Mode().Perm() != want {
				t.Errorf("%s mode = %o, want %o", path, info.Mode().Perm(), want)
			}
		}
	}

	code, list := do(t, srv, http.MethodGet, "/accounts", nil)
	if code != http.StatusOK {
		t.Fatalf("list accounts = %d", code)
	}
	assertNoLeak(t, "accounts list", list)
	if active, _ := list["activeByAgent"].(map[string]any); active["claude"] != "personal" {
		t.Fatalf("activeByAgent = %v", list["activeByAgent"])
	}
	if raw, _ := json.Marshal(list); strings.Contains(string(raw), "applied") {
		t.Fatalf("accounts list exposed internal applied fingerprints: %s", raw)
	}
	code, preview := do(t, srv, http.MethodPost, "/accounts/personal/preview", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("preview = %d: %v", code, preview)
	}
	assertNoLeak(t, "preview", preview)
	code, audit := do(t, srv, http.MethodGet, "/audit", nil)
	if code != http.StatusOK {
		t.Fatalf("audit = %d", code)
	}
	assertNoLeak(t, "audit", audit)
}

func TestAccountSwitchClaudeMirrorAndBack(t *testing.T) {
	srv, home := newAccountTestServer(t)
	volume := t.TempDir()
	if err := os.MkdirAll(filepath.Join(volume, "home", ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("set cloudcli = %d: %v", code, body)
	}
	primary := filepath.Join(home, ".claude", ".credentials.json")
	mirror := filepath.Join(volume, "home", ".claude", ".credentials.json")
	writeCredentialFile(t, primary, claudeCredential("a"))

	if code, body := do(t, srv, http.MethodPut, "/accounts/a", map[string]any{
		"agent": "claude", "label": "A", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("create a = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPost, "/accounts/a/capture", map[string]any{
		"confirm": true, "source": "active",
	}); code != http.StatusOK {
		t.Fatalf("capture a = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPut, "/accounts/b", map[string]any{
		"agent": "claude", "label": "B", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("create b = %d: %v", code, body)
	}
	code, session := do(t, srv, http.MethodPost, "/accounts/b/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("login session b = %d: %v", code, session)
	}
	stagingDir, _ := session["stagingDir"].(string)
	if stagingDir == "" || !strings.HasPrefix(stagingDir, filepath.Join(srv.store.Dir(), "account-staging")) {
		t.Fatalf("stagingDir = %q", stagingDir)
	}
	env, _ := session["env"].(map[string]any)
	if env["CLAUDE_CONFIG_DIR"] != stagingDir {
		t.Fatalf("claude login env = %v", session["env"])
	}
	writeCredentialFile(t, filepath.Join(stagingDir, ".credentials.json"), claudeCredential("b"))
	if raw, err := os.ReadFile(primary); err != nil || !strings.Contains(string(raw), "-a\"") {
		t.Fatalf("login session touched canonical credential: %q err=%v", string(raw), err)
	}
	code, captured := do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{
		"confirm": true, "source": "staging",
	})
	if code != http.StatusOK {
		t.Fatalf("capture b = %d: %v", code, captured)
	}
	if captured["adopted"] != false {
		t.Fatalf("capture b adopted = %v", captured["adopted"])
	}
	if _, err := os.Stat(stagingDir); !os.IsNotExist(err) {
		t.Fatalf("staging dir not cleaned after capture: %v", err)
	}

	code, _, job := mustSwitch(t, srv, "b", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch to b = %d job=%v", code, job)
	}
	assertNoLeak(t, "switch job", job)
	for _, path := range []string{primary, mirror} {
		raw, err := os.ReadFile(path)
		if err != nil || string(raw) != claudeCredential("b") {
			t.Errorf("%s = %q err=%v, want b", path, string(raw), err)
		}
	}
	code, list := do(t, srv, http.MethodGet, "/accounts", nil)
	if code != http.StatusOK {
		t.Fatalf("list = %d", code)
	}
	if active, _ := list["activeByAgent"].(map[string]any); active["claude"] != "b" {
		t.Fatalf("active claude = %v, want b", active["claude"])
	}

	code, _, job = mustSwitch(t, srv, "a", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch back to a = %d job=%v", code, job)
	}
	for _, path := range []string{primary, mirror} {
		raw, err := os.ReadFile(path)
		if err != nil || string(raw) != claudeCredential("a") {
			t.Errorf("%s = %q err=%v, want a", path, string(raw), err)
		}
	}

	// Repeating the current switch is idempotent.
	code, _, job = mustSwitch(t, srv, "a", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("idempotent switch = %d job=%v", code, job)
	}
	if raw, _ := os.ReadFile(primary); string(raw) != claudeCredential("a") {
		t.Fatalf("idempotent switch changed primary: %q", raw)
	}
}

func TestAccountDriftForceAndCaptureUpdate(t *testing.T) {
	srv, home := newAccountTestServer(t)
	primary := filepath.Join(home, ".claude", ".credentials.json")
	writeCredentialFile(t, primary, claudeCredential("a"))
	_, _ = do(t, srv, http.MethodPut, "/accounts/a", map[string]any{"agent": "claude", "label": "A", "confirm": true})
	_, _ = do(t, srv, http.MethodPost, "/accounts/a/capture", map[string]any{"confirm": true, "source": "active"})
	_, _ = do(t, srv, http.MethodPut, "/accounts/b", map[string]any{"agent": "claude", "label": "B", "confirm": true})
	sessionCode, session := do(t, srv, http.MethodPost, "/accounts/b/login-session", map[string]any{"confirm": true})
	if sessionCode != http.StatusOK {
		t.Fatalf("login session = %d: %v", sessionCode, session)
	}
	stagingDir, _ := session["stagingDir"].(string)
	writeCredentialFile(t, filepath.Join(stagingDir, ".credentials.json"), claudeCredential("b"))
	if code, body := do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{
		"confirm": true, "source": "staging",
	}); code != http.StatusOK {
		t.Fatalf("capture b = %d: %v", code, body)
	}

	// External native login rewrites the active credential.
	writeCredentialFile(t, primary, claudeCredential("external"))
	code, body, _ := mustSwitch(t, srv, "b", false)
	if code != http.StatusConflict || body["code"] != "ACCOUNT_DRIFT" {
		t.Fatalf("drift switch = %d: %v", code, body)
	}
	driftPaths, _ := body["driftPaths"].([]any)
	if len(driftPaths) == 0 || driftPaths[0] != primary {
		t.Fatalf("driftPaths = %v, want [%s]", body["driftPaths"], primary)
	}
	if raw, _ := os.ReadFile(primary); string(raw) != claudeCredential("external") {
		t.Fatal("drift-blocked switch modified the credential")
	}

	// force=true discards the external change and audits force=true.
	code, _, job := mustSwitch(t, srv, "b", true)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("force switch = %d job=%v", code, job)
	}
	if raw, _ := os.ReadFile(primary); string(raw) != claudeCredential("b") {
		t.Fatalf("force switch primary = %q", raw)
	}
	_, audit := do(t, srv, http.MethodGet, "/audit", nil)
	rawAudit, _ := json.Marshal(audit)
	if !strings.Contains(string(rawAudit), "account-switch") || !strings.Contains(string(rawAudit), "force=true") {
		t.Fatalf("audit missing forced switch record: %s", rawAudit)
	}
	assertNoLeak(t, "audit", audit)

	// Capture active updates the active snapshot and clears the drift baseline.
	if code, body := do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{
		"confirm": true, "source": "active",
	}); code != http.StatusOK {
		t.Fatalf("recapture b = %d: %v", code, body)
	}
	writeCredentialFile(t, primary, claudeCredential("external2"))
	code, body = do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{"confirm": true, "source": "active"})
	if code != http.StatusOK {
		t.Fatalf("capture external as b = %d: %v", code, body)
	}
	code, _, job = mustSwitch(t, srv, "a", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch to a after recapture = %d job=%v", code, job)
	}
	if raw, _ := os.ReadFile(primary); string(raw) != claudeCredential("a") {
		t.Fatalf("primary after switch to a = %q", raw)
	}
}

func TestAccountProviderMutualExclusion(t *testing.T) {
	srv, home := newAccountTestServer(t)
	primary := filepath.Join(home, ".claude", ".credentials.json")
	writeCredentialFile(t, primary, claudeCredential("a"))
	_, _ = do(t, srv, http.MethodPut, "/accounts/a", map[string]any{"agent": "claude", "label": "A", "confirm": true})
	_, _ = do(t, srv, http.MethodPost, "/accounts/a/capture", map[string]any{"confirm": true, "source": "active"})
	_, _ = do(t, srv, http.MethodPut, "/accounts/b", map[string]any{"agent": "claude", "label": "B", "confirm": true})
	code, session := do(t, srv, http.MethodPost, "/accounts/b/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("login session = %d: %v", code, session)
	}
	writeCredentialFile(t, filepath.Join(session["stagingDir"].(string), ".credentials.json"), claudeCredential("b"))
	if code, body := do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{
		"confirm": true, "source": "staging",
	}); code != http.StatusOK {
		t.Fatalf("capture b = %d: %v", code, body)
	}

	// Activate a custom provider.
	if code, body := do(t, srv, http.MethodPut, "/providers/claude-gw", map[string]any{
		"id": "claude-gw", "baseUrl": "https://example.com/v1", "model": "m",
		"agents": []string{"claude"}, "apiKey": "synthetic-provider-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save provider = %d: %v", code, body)
	}
	code, body := do(t, srv, http.MethodPost, "/providers/claude-gw/activate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("activate provider = %d: %v", code, body)
	}
	if job := waitTestJob(t, srv, body["jobId"].(string)); job["state"] != string(JobSucceeded) {
		t.Fatalf("provider job = %v", job)
	}
	// Operations that touch live canonical paths MUST stay blocked while a Provider is active.
	for _, tc := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodPost, "/accounts/b/switch", map[string]any{"confirm": true}},
		{http.MethodPost, "/accounts/b/capture", map[string]any{"confirm": true, "source": "active"}},
	} {
		code, body := do(t, srv, tc.method, tc.path, tc.body)
		if code != http.StatusConflict || body["code"] != "PROVIDER_ACTIVE" {
			t.Errorf("%s = %d: %v, want 409 PROVIDER_ACTIVE", tc.path, code, body)
		}
	}

	// Isolated staging operations do NOT touch live credentials or provider configs,
	// so they remain allowed while a custom Provider is active.
	sessionCode, sessionBody := do(t, srv, http.MethodPost, "/accounts/b/login-session", map[string]any{"confirm": true})
	if sessionCode != http.StatusOK {
		t.Fatalf("isolated login-session while provider active = %d: %v", sessionCode, sessionBody)
	}
	if stagingDir, _ := sessionBody["stagingDir"].(string); stagingDir != "" {
		writeCredentialFile(t, filepath.Join(stagingDir, ".credentials.json"), claudeCredential("b"))
		capCode, capBody := do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{"confirm": true, "source": "staging"})
		if capCode != http.StatusOK {
			t.Fatalf("isolated capture(staging) while provider active = %d: %v", capCode, capBody)
		}
	}

	// Deactivate the provider; account operations are allowed again.
	code, body = do(t, srv, http.MethodPost, "/providers/claude-gw/deactivate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("deactivate provider = %d: %v", code, body)
	}
	if job := waitTestJob(t, srv, body["jobId"].(string)); job["state"] != string(JobSucceeded) {
		t.Fatalf("deactivate job = %v", job)
	}
	code, body, job := mustSwitch(t, srv, "b", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch after deactivate = %d body=%v job=%v", code, body, job)
	}
}

func TestAccountRecoveryPendingBlocksAndRollback(t *testing.T) {
	srv, home := newAccountTestServer(t)
	primary := filepath.Join(home, ".claude", ".credentials.json")
	original := claudeCredential("a")
	writeCredentialFile(t, primary, original)
	_, _ = do(t, srv, http.MethodPut, "/accounts/a", map[string]any{"agent": "claude", "label": "A", "confirm": true})
	_, _ = do(t, srv, http.MethodPost, "/accounts/a/capture", map[string]any{"confirm": true, "source": "active"})
	_, _ = do(t, srv, http.MethodPut, "/accounts/b", map[string]any{"agent": "claude", "label": "B", "confirm": true})
	code, session := do(t, srv, http.MethodPost, "/accounts/b/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("login session = %d: %v", code, session)
	}
	writeCredentialFile(t, filepath.Join(session["stagingDir"].(string), ".credentials.json"), claudeCredential("b"))
	if code, body := do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{
		"confirm": true, "source": "staging",
	}); code != http.StatusOK {
		t.Fatalf("capture b = %d: %v", code, body)
	}

	// Simulate an interrupted switch: pre-switch original recorded, target
	// already overwritten, pending=true.
	interrupted := claudeCredential("interrupted")
	writeCredentialFile(t, primary, interrupted)
	records, err := srv.store.LoadAccountRecovery()
	if err != nil {
		t.Fatal(err)
	}
	records["claude"] = store.AccountRecovery{
		Pending:           true,
		Agent:             "claude",
		AccountID:         "b",
		PreviousAccountID: "a",
		Files: map[string]store.AccountFileRecovery{
			primary: {Original: []byte(original)},
		},
	}
	if err := srv.store.SaveAccountRecovery(records); err != nil {
		t.Fatal(err)
	}

	code, body, _ := mustSwitch(t, srv, "b", true)
	if code != http.StatusConflict || body["code"] != "RECOVERY_PENDING" {
		t.Fatalf("switch with pending = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{
		"confirm": true, "source": "staging",
	})
	if code != http.StatusConflict || body["code"] != "RECOVERY_PENDING" {
		t.Fatalf("capture with pending = %d: %v", code, body)
	}
	code, list := do(t, srv, http.MethodGet, "/accounts", nil)
	agents, _ := list["agents"].(map[string]any)
	claudeAgent, _ := agents["claude"].(map[string]any)
	if claudeAgent["recoveryPending"] != true {
		t.Fatalf("accounts recoveryPending = %v", claudeAgent["recoveryPending"])
	}

	// Provider activation is also blocked while account recovery is pending.
	if code, body := do(t, srv, http.MethodPut, "/providers/claude-gw", map[string]any{
		"id": "claude-gw", "baseUrl": "https://example.com/v1", "model": "m",
		"agents": []string{"claude"}, "apiKey": "synthetic-provider-key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("save provider = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/providers/claude-gw/activate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("activate provider = %d: %v", code, body)
	}
	if job := waitTestJob(t, srv, body["jobId"].(string)); job["state"] != string(JobFailed) ||
		!strings.Contains(job["error"].(string), "RECOVERY_PENDING") {
		t.Fatalf("provider activation with pending account recovery = %v", job)
	}

	code, body = do(t, srv, http.MethodPost, "/accounts/recovery/rollback", map[string]any{
		"agent": "claude", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("rollback = %d: %v", code, body)
	}
	raw, err := os.ReadFile(primary)
	if err != nil || string(raw) != original {
		t.Fatalf("rollback primary = %q err=%v, want a", string(raw), err)
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(filepath.Join(srv.store.Dir(), "account-recovery.json"))
		if info.Mode().Perm() != 0o600 {
			t.Errorf("account-recovery.json mode = %o, want 0600", info.Mode().Perm())
		}
	}
	code, list = do(t, srv, http.MethodGet, "/accounts", nil)
	active, _ := list["activeByAgent"].(map[string]any)
	if active["claude"] != "a" {
		t.Fatalf("rollback active = %v, want a", active["claude"])
	}
	code, body = do(t, srv, http.MethodPost, "/accounts/recovery/rollback", map[string]any{
		"agent": "claude", "confirm": true,
	})
	if code != http.StatusConflict || body["code"] != "RECOVERY_NOT_PENDING" {
		t.Fatalf("second rollback = %d: %v", code, body)
	}
	code, _, job := mustSwitch(t, srv, "b", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch after rollback = %d job=%v", code, job)
	}
}

func TestAccountCodexCmdcAgyWhitelistsAndTargets(t *testing.T) {
	srv, home := newAccountTestServer(t)
	volume := t.TempDir()
	for _, rel := range []string{".codex", ".commandcode", ".gemini/antigravity-cli"} {
		if err := os.MkdirAll(filepath.Join(volume, "home", rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": volume, "allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("set cloudcli = %d: %v", code, body)
	}

	// codex: CODEX_HOME staging, auth.json target and mirror.
	codexPrimary := filepath.Join(home, ".codex", "auth.json")
	codexMirror := filepath.Join(volume, "home", ".codex", "auth.json")
	writeCredentialFile(t, codexPrimary, codexCredential("a"))
	_, _ = do(t, srv, http.MethodPut, "/accounts/codex-a", map[string]any{"agent": "codex", "label": "A", "confirm": true})
	if code, body := do(t, srv, http.MethodPost, "/accounts/codex-a/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture codex = %d: %v", code, body)
	}
	code, session := do(t, srv, http.MethodPost, "/accounts/codex-a/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("codex login session = %d: %v", code, session)
	}
	env, _ := session["env"].(map[string]any)
	if env["CODEX_HOME"] != session["stagingDir"] {
		t.Fatalf("codex env = %v", session["env"])
	}
	_, _ = do(t, srv, http.MethodPut, "/accounts/codex-b", map[string]any{"agent": "codex", "label": "B", "confirm": true})
	code, session = do(t, srv, http.MethodPost, "/accounts/codex-b/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("codex b login session = %d: %v", code, session)
	}
	writeCredentialFile(t, filepath.Join(session["stagingDir"].(string), "auth.json"), codexCredential("b"))
	if code, body := do(t, srv, http.MethodPost, "/accounts/codex-b/capture", map[string]any{"confirm": true, "source": "staging"}); code != http.StatusOK {
		t.Fatalf("capture codex b = %d: %v", code, body)
	}
	code, _, job := mustSwitch(t, srv, "codex-b", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch codex = %d job=%v", code, job)
	}
	for _, path := range []string{codexPrimary, codexMirror} {
		raw, err := os.ReadFile(path)
		if err != nil || string(raw) != codexCredential("b") {
			t.Errorf("%s = %q err=%v, want b", path, string(raw), err)
		}
	}
	// config.toml is never captured or overwritten.
	codexConfig := filepath.Join(home, ".codex", "config.toml")
	writeCredentialFile(t, codexConfig, "model = \"keep-me\"\n")
	_, _ = do(t, srv, http.MethodPost, "/accounts/codex-b/capture", map[string]any{"confirm": true, "source": "active"})
	if raw, _ := os.ReadFile(codexConfig); string(raw) != "model = \"keep-me\"\n" {
		t.Fatalf("codex config.toml changed: %q", raw)
	}

	// cmdc: HOME staging with CMDC_PRESERVE_HOME, auth.json mirror regular file.
	cmdcPrimary := filepath.Join(home, ".commandcode", "auth.json")
	cmdcMirror := filepath.Join(volume, "home", ".commandcode", "auth.json")
	writeCredentialFile(t, cmdcPrimary, cmdcCredential("a"))
	writeCredentialFile(t, cmdcMirror, cmdcCredential("old"))
	_, _ = do(t, srv, http.MethodPut, "/accounts/cmdc-a", map[string]any{"agent": "cmdc", "label": "A", "confirm": true})
	if code, body := do(t, srv, http.MethodPost, "/accounts/cmdc-a/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture cmdc = %d: %v", code, body)
	}
	code, session = do(t, srv, http.MethodPost, "/accounts/cmdc-a/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("cmdc login session = %d: %v", code, session)
	}
	env, _ = session["env"].(map[string]any)
	if env["HOME"] != session["stagingDir"] || env["CMDC_PRESERVE_HOME"] != "1" {
		t.Fatalf("cmdc env = %v", session["env"])
	}
	if !strings.HasSuffix(session["command"].(string), " login") {
		t.Fatalf("cmdc command = %v", session["command"])
	}
	_, _ = do(t, srv, http.MethodPut, "/accounts/cmdc-b", map[string]any{"agent": "cmdc", "label": "B", "confirm": true})
	code, session = do(t, srv, http.MethodPost, "/accounts/cmdc-b/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("cmdc b login session = %d: %v", code, session)
	}
	writeCredentialFile(t, filepath.Join(session["stagingDir"].(string), ".commandcode", "auth.json"), cmdcCredential("b"))
	if code, body := do(t, srv, http.MethodPost, "/accounts/cmdc-b/capture", map[string]any{"confirm": true, "source": "staging"}); code != http.StatusOK {
		t.Fatalf("capture cmdc b = %d: %v", code, body)
	}
	code, _, job = mustSwitch(t, srv, "cmdc-b", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch cmdc = %d job=%v", code, job)
	}
	for _, path := range []string{cmdcPrimary, cmdcMirror} {
		raw, err := os.ReadFile(path)
		if err != nil || string(raw) != cmdcCredential("b") {
			t.Errorf("%s = %q err=%v, want b", path, string(raw), err)
		}
	}

	// agy: HOME + XDG staging, only the exact file-backed OAuth token; settings.json
	// and env.sh are never captured or overwritten.
	agyDir := filepath.Join(home, ".gemini", "antigravity-cli")
	agyToken := filepath.Join(agyDir, agyCredentialFilename)
	agyMirror := filepath.Join(volume, "home", ".gemini", "antigravity-cli", agyCredentialFilename)
	writeCredentialFile(t, agyToken, agyCredential("a"))
	writeCredentialFile(t, filepath.Join(agyDir, "settings.json"), `{"keep":"settings"}`)
	writeCredentialFile(t, filepath.Join(agyDir, "env.sh"), "export KEEP=1\n")
	_, _ = do(t, srv, http.MethodPut, "/accounts/agy-a", map[string]any{"agent": "agy", "label": "A", "confirm": true})
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy-a/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture agy = %d: %v", code, body)
	}
	code, session = do(t, srv, http.MethodPost, "/accounts/agy-a/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("agy login session = %d: %v", code, session)
	}
	env, _ = session["env"].(map[string]any)
	if env["HOME"] != session["stagingDir"] || env["XDG_CONFIG_HOME"] != filepath.Join(session["stagingDir"].(string), "xdg") {
		t.Fatalf("agy env = %v", session["env"])
	}
	_, _ = do(t, srv, http.MethodPut, "/accounts/agy-b", map[string]any{"agent": "agy", "label": "B", "confirm": true})
	code, session = do(t, srv, http.MethodPost, "/accounts/agy-b/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("agy b login session = %d: %v", code, session)
	}
	writeCredentialFile(t, filepath.Join(session["stagingDir"].(string), ".gemini", "antigravity-cli", agyCredentialFilename), agyCredential("b"))
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy-b/capture", map[string]any{"confirm": true, "source": "staging"}); code != http.StatusOK {
		t.Fatalf("capture agy b = %d: %v", code, body)
	}
	code, _, job = mustSwitch(t, srv, "agy-b", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch agy = %d job=%v", code, job)
	}
	for _, path := range []string{agyToken, agyMirror} {
		if raw, err := os.ReadFile(path); err != nil || string(raw) != agyCredential("b") {
			t.Fatalf("agy token %s = %q err=%v, want b", path, raw, err)
		}
	}
	if raw, _ := os.ReadFile(filepath.Join(agyDir, "settings.json")); string(raw) != `{"keep":"settings"}` {
		t.Fatalf("agy settings.json changed: %q", raw)
	}
	if raw, _ := os.ReadFile(filepath.Join(agyDir, "env.sh")); string(raw) != "export KEEP=1\n" {
		t.Fatalf("agy env.sh changed: %q", raw)
	}
}

func TestAccountAgyCaptureFromPaseoMirrorAndSwitch(t *testing.T) {
	srv, home := newAccountTestServer(t)
	t.Setenv("LWT_VOLUME_PASEO", "")
	volumesRoot := t.TempDir()
	t.Setenv("LWT_VOLUMES_ROOT", volumesRoot)

	paseoHome := filepath.Join(volumesRoot, "paseo", "home")
	paseoToken := filepath.Join(paseoHome, ".gemini", "antigravity-cli", agyCredentialFilename)
	primaryToken := filepath.Join(home, ".gemini", "antigravity-cli", agyCredentialFilename)
	writeCredentialFile(t, paseoToken, agyCredential("paseo"))
	writeCredentialFile(t, filepath.Join(paseoHome, ".gemini", "antigravity-cli", "env.sh"), "export KEEP=1\n")

	if code, body := do(t, srv, http.MethodPut, "/accounts/agy-paseo", map[string]any{
		"agent": "agy", "label": "Paseo", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("create agy account = %d: %v", code, body)
	}
	code, list := do(t, srv, http.MethodGet, "/accounts", nil)
	if code != http.StatusOK {
		t.Fatalf("list accounts = %d", code)
	}
	agents, _ := list["agents"].(map[string]any)
	agyMeta, _ := agents["agy"].(map[string]any)
	if agyMeta["credentialMode"] != "oauth" {
		t.Fatalf("agy credentialMode = %v, want oauth", agyMeta["credentialMode"])
	}
	expectedFiles, _ := agyMeta["expectedFiles"].([]any)
	if len(expectedFiles) != 1 || expectedFiles[0] != agyCredentialFilename {
		t.Fatalf("agy expectedFiles = %v", agyMeta["expectedFiles"])
	}

	// Capture active from the Paseo workbench HOME when /root has no token.
	code, body := do(t, srv, http.MethodPost, "/accounts/agy-paseo/capture", map[string]any{
		"confirm": true, "source": "active",
	})
	if code != http.StatusOK || body["adopted"] != true {
		t.Fatalf("capture active from paseo = %d: %v", code, body)
	}
	if _, err := os.Stat(primaryToken); !os.IsNotExist(err) {
		t.Fatalf("capture created primary token: %v", err)
	}
	code, preview := do(t, srv, http.MethodPost, "/accounts/agy-paseo/preview", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("preview = %d: %v", code, preview)
	}
	targets, _ := preview["targets"].([]any)
	foundPaseo := false
	for _, raw := range targets {
		target, _ := raw.(map[string]any)
		if target["path"] == paseoToken {
			foundPaseo = true
			if target["exists"] != true {
				t.Fatalf("paseo preview target exists = %v", target["exists"])
			}
		}
	}
	if !foundPaseo {
		t.Fatalf("preview targets missing paseo mirror: %v", preview["targets"])
	}

	// Staging capture and switch write the token to both the primary HOME and
	// the Paseo mirror without touching settings/env.sh.
	_, _ = do(t, srv, http.MethodPut, "/accounts/agy-new", map[string]any{"agent": "agy", "label": "New", "confirm": true})
	code, session := do(t, srv, http.MethodPost, "/accounts/agy-new/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("login session = %d: %v", code, session)
	}
	stagingDir := session["stagingDir"].(string)
	writeCredentialFile(t, filepath.Join(stagingDir, ".gemini", "antigravity-cli", agyCredentialFilename), agyCredential("new"))
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy-new/capture", map[string]any{
		"confirm": true, "source": "staging",
	}); code != http.StatusOK {
		t.Fatalf("capture staging = %d: %v", code, body)
	}
	code, _, job := mustSwitch(t, srv, "agy-new", false)
	if code != http.StatusAccepted || job["state"] != string(JobSucceeded) {
		t.Fatalf("switch agy = %d job=%v", code, job)
	}
	for _, path := range []string{primaryToken, paseoToken} {
		if raw, err := os.ReadFile(path); err != nil || string(raw) != agyCredential("new") {
			t.Fatalf("agy token %s = %q err=%v, want new", path, raw, err)
		}
	}
	if raw, _ := os.ReadFile(filepath.Join(paseoHome, ".gemini", "antigravity-cli", "env.sh")); string(raw) != "export KEEP=1\n" {
		t.Fatalf("paseo env.sh changed: %q", raw)
	}
}

func TestAccountAgyCaptureSyncMirrorsAndOutOfSyncDetection(t *testing.T) {
	srv, home := newAccountTestServer(t)
	t.Setenv("LWT_VOLUME_PASEO", "")
	volumesRoot := t.TempDir()
	t.Setenv("LWT_VOLUMES_ROOT", volumesRoot)

	paseoHome := filepath.Join(volumesRoot, "paseo", "home")
	paseoToken := filepath.Join(paseoHome, ".gemini", "antigravity-cli", agyCredentialFilename)
	primaryToken := filepath.Join(home, ".gemini", "antigravity-cli", agyCredentialFilename)
	writeCredentialFile(t, primaryToken, agyCredential("home-admin"))
	writeCredentialFile(t, paseoToken, agyCredential("paseo-old"))
	// Ensure paseoToken is deterministically older than primaryToken so active
	// capture picks primaryToken even on filesystems with nanosecond mtime precision.
	older := time.Now().Add(-time.Minute)
	if err := os.Chtimes(paseoToken, older, older); err != nil {
		t.Fatal(err)
	}

	if code, body := do(t, srv, http.MethodPut, "/accounts/agy-admin", map[string]any{
		"agent": "agy", "label": "Admin", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("create agy account = %d: %v", code, body)
	}
	// Plain capture keeps paseo unchanged and surfaces outOfSyncPaths in GET /accounts.
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy-admin/capture", map[string]any{
		"confirm": true, "source": "active",
	}); code != http.StatusOK {
		t.Fatalf("capture active = %d: %v", code, body)
	}
	code, list := do(t, srv, http.MethodGet, "/accounts", nil)
	if code != http.StatusOK {
		t.Fatalf("list accounts = %d", code)
	}
	agyMeta, _ := list["agents"].(map[string]any)["agy"].(map[string]any)
	if agyMeta["mirrorOutOfSync"] != true {
		t.Fatalf("mirrorOutOfSync = %v, want true", agyMeta["mirrorOutOfSync"])
	}
	outOfSync, _ := agyMeta["outOfSyncPaths"].([]any)
	foundPaseo := false
	for _, raw := range outOfSync {
		if raw == paseoToken {
			foundPaseo = true
		}
	}
	if !foundPaseo {
		t.Fatalf("outOfSyncPaths = %v, want %s", outOfSync, paseoToken)
	}

	// Capture with syncMirrors=true writes the primary token into Paseo and clears outOfSyncPaths.
	code, capBody := do(t, srv, http.MethodPost, "/accounts/agy-admin/capture", map[string]any{
		"confirm": true, "source": "active", "syncMirrors": true,
	})
	if code != http.StatusOK {
		t.Fatalf("capture syncMirrors = %d: %v", code, capBody)
	}
	if raw, err := os.ReadFile(paseoToken); err != nil || string(raw) != agyCredential("home-admin") {
		t.Fatalf("paseo token = %q err=%v, want home-admin", raw, err)
	}
	if info, err := os.Lstat(filepath.Join(paseoHome, ".gemini", "antigravity-cli", agySessionMarkerFilename)); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("paseo session marker missing or invalid: info=%v err=%v", info, err)
	}
	code, list = do(t, srv, http.MethodGet, "/accounts", nil)
	if code != http.StatusOK {
		t.Fatalf("list accounts after sync = %d", code)
	}
	agyMeta, _ = list["agents"].(map[string]any)["agy"].(map[string]any)
	if agyMeta["mirrorOutOfSync"] != false {
		t.Fatalf("mirrorOutOfSync after sync = %v, want false (paths=%v)", agyMeta["mirrorOutOfSync"], agyMeta["outOfSyncPaths"])
	}
}

func TestAccountReconcileActiveAccountMirrors(t *testing.T) {
	srv, home := newAccountTestServer(t)
	t.Setenv("LWT_VOLUME_PASEO", "")
	t.Setenv("LWT_VOLUME_ORCA", "")
	volumesRoot := t.TempDir()
	t.Setenv("LWT_VOLUMES_ROOT", volumesRoot)

	paseoHome := filepath.Join(volumesRoot, "paseo", "home")
	paseoToken := filepath.Join(paseoHome, ".gemini", "antigravity-cli", agyCredentialFilename)
	orcaHome := filepath.Join(volumesRoot, "orca", "home")
	orcaToken := filepath.Join(orcaHome, ".gemini", "antigravity-cli", agyCredentialFilename)
	primaryToken := filepath.Join(home, ".gemini", "antigravity-cli", agyCredentialFilename)
	if err := os.MkdirAll(paseoHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(orcaHome, 0o700); err != nil {
		t.Fatal(err)
	}
	writeCredentialFile(t, primaryToken, agyCredential("home-admin"))
	if code, body := do(t, srv, http.MethodPut, "/accounts/agy-admin", map[string]any{
		"agent": "agy", "label": "Admin", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("create agy account = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy-admin/capture", map[string]any{
		"confirm": true, "source": "active",
	}); code != http.StatusOK {
		t.Fatalf("capture active = %d: %v", code, body)
	}

	// 1. Missing mirrors (Paseo + Orca) are restored with session markers.
	srv.ReconcileActiveAccountMirrors()
	if raw, err := os.ReadFile(paseoToken); err != nil || string(raw) != agyCredential("home-admin") {
		t.Fatalf("reconcile missing paseo token = %q err=%v, want home-admin", raw, err)
	}
	if raw, err := os.ReadFile(orcaToken); err != nil || string(raw) != agyCredential("home-admin") {
		t.Fatalf("reconcile missing orca token = %q err=%v, want home-admin", raw, err)
	}
	if info, err := os.Lstat(filepath.Join(paseoHome, ".gemini", "antigravity-cli", agySessionMarkerFilename)); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("reconcile paseo session marker missing: %v %v", info, err)
	}
	if info, err := os.Lstat(filepath.Join(orcaHome, ".gemini", "antigravity-cli", agySessionMarkerFilename)); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("reconcile orca session marker missing: %v %v", info, err)
	}

	// 2. Strictly newer valid token rotated inside Paseo must be preserved.
	rotated := agyCredential("rotated-in-paseo")
	writeCredentialFile(t, paseoToken, rotated)
	future := time.Now().Add(2 * time.Minute)
	if err := os.Chtimes(paseoToken, future, future); err != nil {
		t.Fatal(err)
	}
	srv.ReconcileActiveAccountMirrors()
	if raw, err := os.ReadFile(paseoToken); err != nil || string(raw) != rotated {
		t.Fatalf("reconcile overwrote newer token: got %q err=%v, want %q", raw, err, rotated)
	}

	// 3. Stale older mirror gets refreshed to active snapshot.
	past := time.Now().Add(-2 * time.Minute)
	if err := os.Chtimes(paseoToken, past, past); err != nil {
		t.Fatal(err)
	}
	srv.ReconcileActiveAccountMirrors()
	if raw, err := os.ReadFile(paseoToken); err != nil || string(raw) != agyCredential("home-admin") {
		t.Fatalf("reconcile did not refresh stale token: got %q err=%v", raw, err)
	}

	// 4. Corrupt mirror gets repaired even with newer mtime.
	writeCredentialFile(t, paseoToken, "{corrupt")
	if err := os.Chtimes(paseoToken, future, future); err != nil {
		t.Fatal(err)
	}
	srv.ReconcileActiveAccountMirrors()
	if raw, err := os.ReadFile(paseoToken); err != nil || string(raw) != agyCredential("home-admin") {
		t.Fatalf("reconcile did not repair corrupt token: got %q err=%v", raw, err)
	}

	// 5. Degenerate/stub mirror with newer mtime must be healed from a real structured OAuth snapshot.
	structuredSnap := `{"token":{"access_token":"real-structured"},"unified":true,"auth_method":"consumer"}`
	writeCredentialFile(t, primaryToken, structuredSnap)
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy-admin/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("recapture structured agy = %d: %v", code, body)
	}
	writeCredentialFile(t, paseoToken, agyCredential("stub-only"))
	if err := os.Chtimes(paseoToken, future, future); err != nil {
		t.Fatal(err)
	}
	srv.ReconcileActiveAccountMirrors()
	if raw, err := os.ReadFile(paseoToken); err != nil || string(raw) != structuredSnap {
		t.Fatalf("reconcile did not heal newer stub token: got %q err=%v, want structured snapshot", raw, err)
	}
}

func TestAccountReconcileConvergesCodexAndAgyAcrossHomesAndUpdatesSnapshot(t *testing.T) {
	srv, home := newAccountTestServer(t)
	cloudVol := t.TempDir()
	paseoVol := t.TempDir()
	orcaVol := t.TempDir()
	for _, v := range []string{cloudVol, paseoVol, orcaVol} {
		if err := os.MkdirAll(filepath.Join(v, "home"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("LWT_VOLUME_CLOUDCLI", cloudVol)
	t.Setenv("LWT_VOLUME_PASEO", paseoVol)
	t.Setenv("LWT_VOLUME_ORCA", orcaVol)
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": cloudVol, "allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("config = %d: %v", code, body)
	}

	// 1. Codex: primary home & snapshot hold bare OPENAI_API_KEY, cloudcli holds real ChatGPT OAuth.
	bareKey := `{"OPENAI_API_KEY":"sk-bare-legacy"}`
	chatgptOAuth := `{"auth_mode":"chatgpt","last_refresh":"2026-12-19T16:03:00Z","tokens":{"access_token":"tok-a","refresh_token":"tok-r"}}`
	rootCodex := filepath.Join(home, ".codex", "auth.json")
	cloudCodex := filepath.Join(cloudVol, "home", ".codex", "auth.json")
	writeCredentialFile(t, rootCodex, bareKey)
	if code, body := do(t, srv, http.MethodPut, "/accounts/codex-sub", map[string]any{"agent": "codex", "label": "Sub", "confirm": true}); code != http.StatusOK {
		t.Fatalf("create codex = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPost, "/accounts/codex-sub/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture codex = %d: %v", code, body)
	}
	if code, body, _ := mustSwitch(t, srv, "codex-sub", false); code != http.StatusOK && code != http.StatusAccepted {
		t.Fatalf("switch codex = %d: %v", code, body)
	}
	writeCredentialFile(t, cloudCodex, chatgptOAuth)
	srv.ReconcileActiveAccountMirrors()
	if got, _ := os.ReadFile(rootCodex); string(got) != chatgptOAuth {
		t.Fatalf("root codex auth not healed from cloudcli chatgpt OAuth: %s", got)
	}
	snapCodex, _, err := srv.loadAccountSnapshot("codex", "codex-sub")
	if err != nil || string(snapCodex["auth.json"]) != chatgptOAuth {
		t.Fatalf("codex snapshot not updated to chatgpt OAuth: %v %s", err, snapCodex["auth.json"])
	}

	// Capture must prefer structured chatgpt OAuth over bare primary key.
	writeCredentialFile(t, rootCodex, bareKey)
	captured, capErr := srv.captureCredentialsFromActive("codex")
	if capErr != nil || string(captured["auth.json"]) != chatgptOAuth {
		t.Fatalf("captureCredentialsFromActive should prefer structured OAuth: %v %s", capErr, captured["auth.json"])
	}

	// 2. Agy: snapshot & cloudcli hold expired token, paseo holds fresher rotated token.
	staleAgy := `{"token":{"access_token":"old","expiry":"2026-12-19T07:00:00Z"},"unified":true,"auth_method":"consumer"}`
	freshAgy := `{"token":{"access_token":"fresh","expiry":"2026-12-20T09:00:00Z"},"unified":true,"auth_method":"consumer"}`
	rootAgy := filepath.Join(home, ".gemini", "antigravity-cli", agyCredentialFilename)
	cloudAgy := filepath.Join(cloudVol, "home", ".gemini", "antigravity-cli", agyCredentialFilename)
	paseoAgy := filepath.Join(paseoVol, "home", ".gemini", "antigravity-cli", agyCredentialFilename)
	orcaAgy := filepath.Join(orcaVol, "home", ".gemini", "antigravity-cli", agyCredentialFilename)
	writeCredentialFile(t, rootAgy, staleAgy)
	if code, body := do(t, srv, http.MethodPut, "/accounts/agy-sub", map[string]any{"agent": "agy", "label": "Agy", "confirm": true}); code != http.StatusOK {
		t.Fatalf("create agy = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy-sub/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture agy = %d: %v", code, body)
	}
	if code, body, _ := mustSwitch(t, srv, "agy-sub", false); code != http.StatusOK && code != http.StatusAccepted {
		t.Fatalf("switch agy = %d: %v", code, body)
	}
	writeCredentialFile(t, paseoAgy, freshAgy)
	srv.ReconcileActiveAccountMirrors()
	for _, dst := range []string{rootAgy, cloudAgy, orcaAgy, paseoAgy} {
		if got, err := os.ReadFile(dst); err != nil || string(got) != freshAgy {
			t.Fatalf("agy mirror %s not converged to fresh token: err=%v got=%s", dst, err, got)
		}
	}
	snapAgy, _, err := srv.loadAccountSnapshot("agy", "agy-sub")
	if err != nil || string(snapAgy[agyCredentialFilename]) != freshAgy {
		t.Fatalf("agy snapshot not updated to fresh token: %v %s", err, snapAgy[agyCredentialFilename])
	}

	// 3. Claude: claudeAiOauth with newer epoch-ms expiresAt converges across homes and updates snapshot.
	staleClaude := `{"claudeAiOauth":{"accessToken":"old-at","refreshToken":"old-rt","expiresAt":1766100000000}}`
	freshClaude := `{"claudeAiOauth":{"accessToken":"new-at","refreshToken":"new-rt","expiresAt":1766200000000}}`
	rootClaude := filepath.Join(home, ".claude", ".credentials.json")
	cloudClaude := filepath.Join(cloudVol, "home", ".claude", ".credentials.json")
	writeCredentialFile(t, rootClaude, staleClaude)
	if code, body := do(t, srv, http.MethodPut, "/accounts/claude-sub", map[string]any{"agent": "claude", "label": "Claude", "confirm": true}); code != http.StatusOK {
		t.Fatalf("create claude = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPost, "/accounts/claude-sub/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture claude = %d: %v", code, body)
	}
	if code, body, _ := mustSwitch(t, srv, "claude-sub", false); code != http.StatusOK && code != http.StatusAccepted {
		t.Fatalf("switch claude = %d: %v", code, body)
	}
	writeCredentialFile(t, cloudClaude, freshClaude)
	srv.ReconcileActiveAccountMirrors()
	if got, err := os.ReadFile(rootClaude); err != nil || string(got) != freshClaude {
		t.Fatalf("root claude .credentials.json not converged: err=%v got=%s", err, got)
	}
	snapClaude, _, err := srv.loadAccountSnapshot("claude", "claude-sub")
	if err != nil || string(snapClaude[".credentials.json"]) != freshClaude {
		t.Fatalf("claude snapshot not updated to fresh expiresAt token: %v %s", err, snapClaude[".credentials.json"])
	}

	// 4. Orca's internal codex-runtime-home receives active codex OAuth and MCP targets.
	orcaCodexHome := filepath.Join(orcaVol, "data", "codex-runtime-home", "home")
	if err := os.MkdirAll(filepath.Join(orcaCodexHome, "skills", ".system"), 0o700); err != nil {
		t.Fatal(err)
	}
	srv.ReconcileActiveAccountMirrors()
	if got, err := os.ReadFile(filepath.Join(orcaCodexHome, "auth.json")); err != nil || string(got) != chatgptOAuth {
		t.Fatalf("orca codex-runtime-home auth.json not converged: err=%v got=%s", err, got)
	}
	foundMcp := false
	for _, tgt := range srv.mcpTargets() {
		if tgt.ID == "codex" {
			for _, extra := range tgt.ExtraPaths {
				if extra == filepath.Join(orcaCodexHome, "config.toml") {
					foundMcp = true
				}
			}
		}
	}
	if !foundMcp {
		t.Fatalf("mcpTargets missing orca codex-runtime-home config.toml")
	}
}

func TestAccountAgyMissingCredentialAndAPIKeyMode(t *testing.T) {
	srv, home := newAccountTestServer(t)
	t.Setenv("LWT_VOLUME_PASEO", "")
	t.Setenv("LWT_VOLUME_CLOUDCLI", "")
	t.Setenv("LWT_VOLUMES_ROOT", t.TempDir())
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"cloudcliVolume": t.TempDir(), "allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("set isolated cloudcli volume = %d: %v", code, body)
	}
	agyDir := filepath.Join(home, ".gemini", "antigravity-cli")
	if code, body := do(t, srv, http.MethodPut, "/accounts/agy-key", map[string]any{
		"agent": "agy", "label": "Key", "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("create agy account = %d: %v", code, body)
	}

	code, body := do(t, srv, http.MethodPost, "/accounts/agy-key/capture", map[string]any{
		"confirm": true, "source": "active",
	})
	if code != http.StatusConflict || body["code"] != "ACCOUNT_NO_CREDENTIALS" {
		t.Fatalf("capture missing agy = %d: %v", code, body)
	}
	if body["credentialMode"] != "missing" {
		t.Fatalf("credentialMode = %v, want missing", body["credentialMode"])
	}
	if msg, _ := body["error"].(string); !strings.Contains(msg, "file-based OAuth") || !strings.Contains(msg, agyCredentialFilename) {
		t.Fatalf("missing agy error = %q", msg)
	}
	assertNoLeak(t, "agy missing error", body)

	apiKey := "export GEMINI_API_KEY=\"" + accountSentinel + "-api-key\"\n"
	writeCredentialFile(t, filepath.Join(agyDir, "env.sh"), apiKey)
	code, body = do(t, srv, http.MethodPost, "/accounts/agy-key/capture", map[string]any{
		"confirm": true, "source": "active",
	})
	if code != http.StatusConflict || body["code"] != "ACCOUNT_NO_CREDENTIALS" {
		t.Fatalf("capture api-key agy = %d: %v", code, body)
	}
	if body["credentialMode"] != "api-key" {
		t.Fatalf("credentialMode = %v, want api-key", body["credentialMode"])
	}
	if msg, _ := body["error"].(string); !strings.Contains(msg, "API key") || !strings.Contains(msg, "GEMINI_API_KEY") {
		t.Fatalf("api-key agy error = %q", msg)
	}
	assertNoLeak(t, "agy api-key error", body)
	code, list := do(t, srv, http.MethodGet, "/accounts", nil)
	if code != http.StatusOK {
		t.Fatalf("list accounts = %d: %v", code, list)
	}
	agents, _ := list["agents"].(map[string]any)
	agyMeta, _ := agents["agy"].(map[string]any)
	if agyMeta["credentialMode"] != "api-key" {
		t.Fatalf("agents agy credentialMode = %v, want api-key", agyMeta["credentialMode"])
	}
	assertNoLeak(t, "agy account list", list)
}

func TestAccountValidationDeleteAndStagingCleanup(t *testing.T) {
	srv, home := newAccountTestServer(t)
	primary := filepath.Join(home, ".claude", ".credentials.json")
	writeCredentialFile(t, primary, claudeCredential("a"))

	code, body := do(t, srv, http.MethodPut, "/accounts/Bad_ID", map[string]any{"agent": "claude", "confirm": true})
	if code != http.StatusBadRequest || body["code"] != "INVALID_ACCOUNT_ID" {
		t.Fatalf("bad id = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPut, "/accounts/a", map[string]any{"agent": "claude"})
	if code != http.StatusBadRequest || body["code"] != "CONFIRM_REQUIRED" {
		t.Fatalf("missing confirm = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPut, "/accounts/a", map[string]any{"agent": "claude", "label": "A", "confirm": true})
	if code != http.StatusOK {
		t.Fatalf("create = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPut, "/accounts/a", map[string]any{"agent": "codex", "label": "A", "confirm": true})
	if code != http.StatusConflict || body["code"] != "ACCOUNT_AGENT_IMMUTABLE" {
		t.Fatalf("agent change = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPut, "/accounts/a", map[string]any{"agent": "claude", "label": "Renamed", "confirm": true})
	if code != http.StatusOK {
		t.Fatalf("rename = %d: %v", code, body)
	}

	// Staging capture fails cleanly and keeps the staging dir for retry.
	_, _ = do(t, srv, http.MethodPut, "/accounts/b", map[string]any{"agent": "claude", "label": "B", "confirm": true})
	code, session := do(t, srv, http.MethodPost, "/accounts/b/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("login session = %d: %v", code, session)
	}
	stagingDir := session["stagingDir"].(string)
	writeCredentialFile(t, filepath.Join(stagingDir, "settings.json"), `{"not":"whitelisted"}`)
	code, body = do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{"confirm": true, "source": "staging"})
	if code != http.StatusConflict || body["code"] != "ACCOUNT_NO_CREDENTIALS" {
		t.Fatalf("capture without credential = %d: %v", code, body)
	}
	if _, err := os.Stat(stagingDir); err != nil {
		t.Fatalf("failed capture removed staging dir: %v", err)
	}
	writeCredentialFile(t, filepath.Join(stagingDir, ".credentials.json"), claudeCredential("b"))
	// Extra non-whitelisted files are ignored.
	if code, body := do(t, srv, http.MethodPost, "/accounts/b/capture", map[string]any{"confirm": true, "source": "staging"}); code != http.StatusOK {
		t.Fatalf("capture b = %d: %v", code, body)
	}
	snapshotNames := func(agent, id string) []string {
		entries, err := os.ReadDir(filepath.Join(srv.store.Dir(), "account-snapshots", agent, id))
		if err != nil {
			t.Fatal(err)
		}
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			names = append(names, entry.Name())
		}
		return names
	}
	names := snapshotNames("claude", "b")
	for _, name := range names {
		if name == "settings.json" {
			t.Fatalf("non-whitelisted file entered snapshot: %v", names)
		}
	}

	// Active account cannot be deleted.
	_, _ = do(t, srv, http.MethodPost, "/accounts/a/capture", map[string]any{"confirm": true, "source": "active"})
	if code, body := do(t, srv, http.MethodDelete, "/accounts/a?confirm=true", nil); code != http.StatusConflict || body["code"] != "ACCOUNT_ACTIVE" {
		t.Fatalf("delete active = %d: %v", code, body)
	}
	// Non-active account delete removes snapshot and metadata, not canonical file.
	if code, body := do(t, srv, http.MethodDelete, "/accounts/b?confirm=true", nil); code != http.StatusOK {
		t.Fatalf("delete b = %d: %v", code, body)
	}
	if _, err := os.Stat(filepath.Join(srv.store.Dir(), "account-snapshots", "claude", "b")); !os.IsNotExist(err) {
		t.Fatalf("snapshot dir survived delete: %v", err)
	}
	if raw, err := os.ReadFile(primary); err != nil || string(raw) != claudeCredential("a") {
		t.Fatalf("delete changed canonical file: %q err=%v", string(raw), err)
	}
	// Missing snapshot switch is rejected.
	_, _ = do(t, srv, http.MethodPut, "/accounts/empty", map[string]any{"agent": "claude", "label": "Empty", "confirm": true})
	code, body, _ = mustSwitch(t, srv, "empty", false)
	if code != http.StatusConflict || body["code"] != "ACCOUNT_SNAPSHOT_MISSING" {
		t.Fatalf("switch without snapshot = %d: %v", code, body)
	}

	// Stale staging cleanup only touches old directories under the staging root.
	oldDir := filepath.Join(srv.store.Dir(), "account-staging", "claude", "old")
	newDir := filepath.Join(srv.store.Dir(), "account-staging", "claude", "fresh")
	invalidDir := filepath.Join(srv.store.Dir(), "account-staging", "claude", "Bad_Dir")
	for _, dir := range []string{oldDir, newDir, invalidDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	oldTime := time.Now().Add(-48 * time.Hour)
	_ = os.Chtimes(oldDir, oldTime, oldTime)
	_ = os.Chtimes(invalidDir, oldTime, oldTime)
	cleanupStaleAccountStaging(srv.store.Dir(), time.Hour)
	if _, err := os.Stat(oldDir); !os.IsNotExist(err) {
		t.Errorf("stale staging dir not removed")
	}
	if _, err := os.Stat(newDir); err != nil {
		t.Errorf("fresh staging dir removed: %v", err)
	}
	if _, err := os.Stat(invalidDir); err != nil {
		t.Errorf("invalid-id staging dir removed: %v", err)
	}
}

func TestAgyDeriveStaticStatusRefreshable(t *testing.T) {
	now := time.Now().UTC()
	expiredAt := now.Add(-2 * time.Hour).Format(time.RFC3339)

	withRefresh := []byte(`{"token":{"access_token":"tok-old","refresh_token":"rt-valid","expiry":"` + expiredAt + `"},"id_token_email":"alice@example.com"}`)
	st := deriveStaticStatus("agy", agyCredentialFilename, withRefresh, now)
	if st.State != accountStateRefreshable {
		t.Fatalf("with refresh_token state = %q, want %q (reason=%s)", st.State, accountStateRefreshable, st.Reason)
	}

	withoutRefresh := []byte(`{"token":{"access_token":"tok-old","expiry":"` + expiredAt + `"},"id_token_email":"alice@example.com"}`)
	st2 := deriveStaticStatus("agy", agyCredentialFilename, withoutRefresh, now)
	if st2.State != accountStateExpired {
		t.Fatalf("without refresh_token state = %q, want %q (reason=%s)", st2.State, accountStateExpired, st2.Reason)
	}
}

func TestAccountSwitchAutoWritebackSameEmailAndBlockDifferentEmail(t *testing.T) {
	srv, home := newAccountTestServer(t)
	primaryToken := filepath.Join(home, ".gemini", "antigravity-cli", agyCredentialFilename)

	t1 := time.Now().UTC().Add(1 * time.Hour).Format(time.RFC3339)
	t2 := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
	aliceOld := `{"token":{"access_token":"alice-v1","refresh_token":"rt-alice","expiry":"` + t1 + `"},"id_token_email":"alice@example.com"}`
	aliceRefreshed := `{"token":{"access_token":"alice-v2","refresh_token":"rt-alice","expiry":"` + t2 + `"},"id_token_email":"alice@example.com"}`
	bobCred := `{"token":{"access_token":"bob-v1","refresh_token":"rt-bob","expiry":"` + t1 + `"},"id_token_email":"bob@example.com"}`
	charlieCred := `{"token":{"access_token":"charlie-v1","refresh_token":"rt-charlie","expiry":"` + t2 + `"},"id_token_email":"charlie@example.com"}`

	writeCredentialFile(t, primaryToken, aliceOld)
	_, _ = do(t, srv, http.MethodPut, "/accounts/alice", map[string]any{"agent": "agy", "label": "Alice", "confirm": true})
	if code, body := do(t, srv, http.MethodPost, "/accounts/alice/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture alice = %d: %v", code, body)
	}

	_, _ = do(t, srv, http.MethodPut, "/accounts/bob", map[string]any{"agent": "agy", "label": "Bob", "confirm": true})
	_, session := do(t, srv, http.MethodPost, "/accounts/bob/login-session", map[string]any{"confirm": true})
	stagingDir, _ := session["stagingDir"].(string)
	writeCredentialFile(t, filepath.Join(stagingDir, ".gemini", "antigravity-cli", agyCredentialFilename), bobCred)
	if code, body := do(t, srv, http.MethodPost, "/accounts/bob/capture", map[string]any{"confirm": true, "source": "staging"}); code != http.StatusOK {
		t.Fatalf("capture bob = %d: %v", code, body)
	}

	// Simulate agy refreshing Alice's token in-place while Alice is active.
	writeCredentialFile(t, primaryToken, aliceRefreshed)

	// Switching to Bob without force=true should auto-writeback Alice's refreshed token and succeed.
	code, body, job := mustSwitch(t, srv, "bob", false)
	if code != http.StatusAccepted || job["state"] != "succeeded" {
		t.Fatalf("switch to bob after same-email refresh = %d body=%v job=%v", code, body, job)
	}
	files, _, err := srv.loadAccountSnapshot("agy", "alice")
	if err != nil || string(files[agyCredentialFilename]) != aliceRefreshed {
		t.Fatalf("alice snapshot was not auto-written back: err=%v got=%q", err, string(files[agyCredentialFilename]))
	}

	// Now simulate an external switch to a completely different email (Charlie) while Bob is active.
	writeCredentialFile(t, primaryToken, charlieCred)
	code, body, _ = mustSwitch(t, srv, "alice", false)
	if code != http.StatusConflict || body["code"] != "ACCOUNT_DRIFT" {
		t.Fatalf("different-email drift must be blocked, got %d: %v", code, body)
	}
	bobFiles, _, err := srv.loadAccountSnapshot("agy", "bob")
	if err != nil || string(bobFiles[agyCredentialFilename]) != bobCred {
		t.Fatalf("bob snapshot must not be overwritten by charlie: err=%v got=%q", err, string(bobFiles[agyCredentialFilename]))
	}
}

func TestAccountProbeSingleEndpoint(t *testing.T) {
	srv, _ := newAccountTestServer(t)
	if code, body := do(t, srv, http.MethodPost, "/accounts/missing-id/probe", map[string]any{}); code != http.StatusNotFound {
		t.Fatalf("probe missing = %d: %v", code, body)
	}
	_, _ = do(t, srv, http.MethodPut, "/accounts/empty-agy", map[string]any{"agent": "agy", "label": "Empty", "confirm": true})
	if code, body := do(t, srv, http.MethodPost, "/accounts/empty-agy/probe", map[string]any{}); code != http.StatusConflict || body["code"] != "ACCOUNT_SNAPSHOT_MISSING" {
		t.Fatalf("probe without snapshot = %d: %v", code, body)
	}
}

func TestCodexSwitchAutoWritebackSameAccountIDAndBlockDifferentAccountID(t *testing.T) {
	srv, home := newAccountTestServer(t)
	primaryAuth := filepath.Join(home, ".codex", "auth.json")

	t1 := time.Now().UTC().Add(-1 * time.Hour).Format(time.RFC3339)
	t2 := time.Now().UTC().Format(time.RFC3339)
	acctAOld := `{"auth_mode":"chatgpt","tokens":{"access_token":"a-v1","refresh_token":"rt-a-v1","account_id":"acct-uuid-a"},"last_refresh":"` + t1 + `"}`
	acctARotated := `{"auth_mode":"chatgpt","tokens":{"access_token":"a-v2","refresh_token":"rt-a-v2","account_id":"acct-uuid-a"},"last_refresh":"` + t2 + `"}`
	acctB := `{"auth_mode":"chatgpt","tokens":{"access_token":"b-v1","refresh_token":"rt-b-v1","account_id":"acct-uuid-b"},"last_refresh":"` + t1 + `"}`
	acctC := `{"auth_mode":"chatgpt","tokens":{"access_token":"c-v1","refresh_token":"rt-c-v1","account_id":"acct-uuid-c"},"last_refresh":"` + t2 + `"}`

	writeCredentialFile(t, primaryAuth, acctAOld)
	_, _ = do(t, srv, http.MethodPut, "/accounts/codex-a", map[string]any{"agent": "codex", "label": "Codex A", "confirm": true})
	if code, body := do(t, srv, http.MethodPost, "/accounts/codex-a/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture codex-a = %d: %v", code, body)
	}

	_, _ = do(t, srv, http.MethodPut, "/accounts/codex-b", map[string]any{"agent": "codex", "label": "Codex B", "confirm": true})
	_, session := do(t, srv, http.MethodPost, "/accounts/codex-b/login-session", map[string]any{"confirm": true})
	stagingDir, _ := session["stagingDir"].(string)
	writeCredentialFile(t, filepath.Join(stagingDir, "auth.json"), acctB)
	if code, body := do(t, srv, http.MethodPost, "/accounts/codex-b/capture", map[string]any{"confirm": true, "source": "staging"}); code != http.StatusOK {
		t.Fatalf("capture codex-b = %d: %v", code, body)
	}

	// Simulate Codex rotating refresh_token in-place for the same account_id.
	writeCredentialFile(t, primaryAuth, acctARotated)
	code, body, job := mustSwitch(t, srv, "codex-b", false)
	if code != http.StatusAccepted || job["state"] != "succeeded" {
		t.Fatalf("switch to codex-b after same-account rotation = %d body=%v job=%v", code, body, job)
	}
	files, _, err := srv.loadAccountSnapshot("codex", "codex-a")
	if err != nil || string(files["auth.json"]) != acctARotated {
		t.Fatalf("codex-a rotated refresh_token was not auto-written back: err=%v got=%q", err, string(files["auth.json"]))
	}

	// Different account_id in live HOME must still trigger ACCOUNT_DRIFT.
	writeCredentialFile(t, primaryAuth, acctC)
	code, body, _ = mustSwitch(t, srv, "codex-a", false)
	if code != http.StatusConflict || body["code"] != "ACCOUNT_DRIFT" {
		t.Fatalf("different codex account_id drift must be blocked, got %d: %v", code, body)
	}
}
