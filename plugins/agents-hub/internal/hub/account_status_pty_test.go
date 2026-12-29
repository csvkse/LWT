package hub

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/agents-hub/internal/provider"
)

func TestMaskEmailAndExtractArtifacts(t *testing.T) {
	if got := maskEmail("alice.smith@gmail.com"); got != "al***@g***.com" {
		t.Fatalf("maskEmail = %q, want al***@g***.com", got)
	}
	if got := maskEmail("a@b.io"); got != "*@b.io" {
		t.Fatalf("maskEmail short = %q", got)
	}
	if got := maskEmail("not-an-email"); got != "" {
		t.Fatalf("maskEmail invalid = %q", got)
	}

	raw := "Visit https://accounts.google.com/o/oauth2/v2/auth?client_id=123&scope=openid or http://evil.example.com/oauth or https://evil.example.com/login\nCode: ABCD-EF12\n"
	urls, code := extractOAuthArtifacts(raw, nil)
	if len(urls) != 1 || !strings.HasPrefix(urls[0], "https://accounts.google.com/") {
		t.Fatalf("extractOAuthArtifacts urls = %v, want single google oauth URL", urls)
	}
	if code != "ABCD-EF12" {
		t.Fatalf("extractOAuthArtifacts deviceCode = %q, want ABCD-EF12", code)
	}
}

func TestDeriveStaticStatusTiers(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

	// Valid agy OAuth token with future expiry and masked email.
	validAgy := []byte(fmt.Sprintf(`{"token":{"access_token":"tok","refresh_token":"ref","expiry":%q},"id_token_email":"secretuser@gmail.com"}`,
		now.Add(2*time.Hour).Format(time.RFC3339)))
	st := deriveStaticStatus(provider.AgentAgy, agyCredentialFilename, validAgy, now)
	if st.State != accountStateValid || st.EmailMasked != "se***@g***.com" {
		t.Fatalf("valid agy = %+v", st)
	}

	// Expiring soon agy token.
	soonAgy := []byte(fmt.Sprintf(`{"token":{"access_token":"tok","expiry":%q}}`,
		now.Add(10*time.Minute).Format(time.RFC3339)))
	if got := deriveStaticStatus(provider.AgentAgy, agyCredentialFilename, soonAgy, now).State; got != accountStateExpiringSoon {
		t.Fatalf("expiring soon = %q, want %q", got, accountStateExpiringSoon)
	}

	// Expired Claude access token with refreshToken is refreshable.
	refreshableClaude := []byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":%d}}`,
		now.Add(-5*time.Minute).UnixMilli()))
	if got := deriveStaticStatus(provider.AgentClaude, ".credentials.json", refreshableClaude, now).State; got != accountStateRefreshable {
		t.Fatalf("refreshable claude = %q, want %q", got, accountStateRefreshable)
	}

	// Expired Claude access token without refreshToken is expired.
	expiredClaude := []byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"a","expiresAt":%d}}`,
		now.Add(-5*time.Minute).UnixMilli()))
	if got := deriveStaticStatus(provider.AgentClaude, ".credentials.json", expiredClaude, now).State; got != accountStateExpired {
		t.Fatalf("expired claude = %q, want %q", got, accountStateExpired)
	}

	// Bare Codex API key.
	codexKey := []byte(`{"OPENAI_API_KEY":"sk-test-placeholder"}`)
	if got := deriveStaticStatus(provider.AgentCodex, "auth.json", codexKey, now).State; got != accountStateAPIKey {
		t.Fatalf("codex api key = %q, want %q", got, accountStateAPIKey)
	}
}

func TestClassifyProbeOutput(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name           string
		agent          string
		exitCode       int
		output         string
		providerActive bool
		hasOAuth       bool
		hasAPIKeyEnv   bool
		want           string
	}{
		{"agy revoked", provider.AgentAgy, 1, "Error: not signed in (saved credentials are expired or revoked); oauth2: \"invalid_grant\"", false, true, false, accountStateRevoked},
		{"agy signed in", provider.AgentAgy, 0, "Signed in as tester@gmail.com (Google OAuth).", false, true, false, accountStateValid},
		{"agy api key", provider.AgentAgy, 1, "not signed in", false, false, true, accountStateAPIKey},
		{"claude gateway false positive", provider.AgentClaude, 0, `{"loggedIn":true,"authMethod":"oauth_token"}`, true, false, false, accountStateAPIKey},
		{"claude real oauth", provider.AgentClaude, 0, `{"loggedIn":true,"authMethod":"claude.ai","email":"dev@example.com"}`, false, true, false, accountStateValid},
		{"claude signed out", provider.AgentClaude, 1, `{"loggedIn":false}`, false, false, false, accountStateSignedOut},
		{"codex chatgpt", provider.AgentCodex, 0, "Logged in using ChatGPT", false, true, false, accountStateValid},
		{"codex api key", provider.AgentCodex, 0, "Logged in using API key", false, false, true, accountStateAPIKey},
		{"cmdc not auth", provider.AgentCmdc, 1, "Not authenticated", false, false, false, accountStateSignedOut},
		{"network error", provider.AgentAgy, 1, "dial tcp: i/o timeout", false, true, false, accountStateNetworkError},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyProbeOutput(tc.agent, tc.exitCode, tc.output, tc.providerActive, tc.hasOAuth, tc.hasAPIKeyEnv, now)
			if got.State != tc.want {
				t.Fatalf("got state=%q (%s), want %q", got.State, got.Reason, tc.want)
			}
			// Never leak raw secret email or raw CLI text.
			if strings.Contains(got.EmailMasked, "tester@") || strings.Contains(got.EmailMasked, "dev@") {
				t.Fatalf("raw email leaked: %q", got.EmailMasked)
			}
		})
	}
}

func TestAccountsEndpointExposesStatusAndStagingAutoDetect(t *testing.T) {
	srv, home := newAccountTestServer(t)
	now := time.Now().UTC()
	token := fmt.Sprintf(`{"token":{"access_token":"synthetic-a","refresh_token":"synthetic-r","expiry":%q},"id_token_email":"alice.demo@gmail.com"}`,
		now.Add(2*time.Hour).Format(time.RFC3339))
	agyPath := filepath.Join(home, ".gemini", "antigravity-cli", agyCredentialFilename)
	writeCredentialFile(t, agyPath, token)

	if code, body := do(t, srv, http.MethodPut, "/accounts/agy1", map[string]any{"agent": "agy", "label": "Main", "confirm": true}); code != http.StatusOK {
		t.Fatalf("put agy1 = %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPost, "/accounts/agy1/capture", map[string]any{"confirm": true, "source": "active"}); code != http.StatusOK {
		t.Fatalf("capture agy1 = %d: %v", code, body)
	}

	code, list := do(t, srv, http.MethodGet, "/accounts", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /accounts = %d: %v", code, list)
	}
	if strings.Contains(fmt.Sprint(list), "alice.demo@gmail.com") || strings.Contains(fmt.Sprint(list), "synthetic-a") {
		t.Fatalf("GET /accounts leaked raw email or token: %v", list)
	}
	agents := list["agents"].(map[string]any)
	agyMeta := agents["agy"].(map[string]any)
	if agyMeta["allowIsolatedLogin"] != true || agyMeta["credentialMode"] != "oauth" {
		t.Fatalf("agyMeta = %v", agyMeta)
	}
	homeStatuses := agyMeta["homeStatuses"].([]any)
	if len(homeStatuses) == 0 {
		t.Fatalf("expected non-empty homeStatuses")
	}
	accts := list["accounts"].([]any)
	st := accts[0].(map[string]any)["status"].(map[string]any)
	if st["state"] != accountStateValid || st["emailMasked"] != "al***@g***.com" {
		t.Fatalf("account status = %v", st)
	}

	// Staging auto-detect: not ready before token written, ready once written.
	if code, body := do(t, srv, http.MethodPut, "/accounts/agy2", map[string]any{"agent": "agy", "label": "Second", "confirm": true}); code != http.StatusOK {
		t.Fatalf("put agy2 = %d: %v", code, body)
	}
	code, session := do(t, srv, http.MethodPost, "/accounts/agy2/login-session", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("login-session = %d: %v", code, session)
	}
	code, s1 := do(t, srv, http.MethodGet, "/accounts/agy2/staging-status", nil)
	if code != http.StatusOK || s1["ready"] != false {
		t.Fatalf("staging-status before write = %d: %v", code, s1)
	}
	stagingDir := session["stagingDir"].(string)
	writeCredentialFile(t, filepath.Join(stagingDir, ".gemini", "antigravity-cli", agyCredentialFilename), token)
	code, s2 := do(t, srv, http.MethodGet, "/accounts/agy2/staging-status", nil)
	if code != http.StatusOK || s2["ready"] != true || s2["emailMasked"] != "al***@g***.com" {
		t.Fatalf("staging-status after write = %d: %v", code, s2)
	}
}

func TestAccountProbeWithFakeCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script stub requires POSIX")
	}
	srv, home := newAccountTestServer(t)
	binDir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\necho 'Error: not signed in (saved credentials are expired or revoked); oauth2: \"invalid_grant\"'\nexit 1\n"
	if err := os.WriteFile(filepath.Join(binDir, "agy"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	code, body := do(t, srv, http.MethodPost, "/accounts/probe", map[string]any{"agent": "agy", "force": true})
	if code != http.StatusOK {
		t.Fatalf("probe = %d: %v", code, body)
	}
	agyRes := body["results"].(map[string]any)["agy"].(map[string]any)
	st := agyRes["status"].(map[string]any)
	if st["state"] != accountStateRevoked {
		t.Fatalf("probe state = %v, want %q", st, accountStateRevoked)
	}
}

func TestStartCommandInPTYAndSessionGuards(t *testing.T) {
	srv, _ := newAccountTestServer(t)
	if code, body := do(t, srv, http.MethodPost, "/accounts/missing/login-pty", map[string]any{"confirm": false}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 confirm required, got %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodPost, "/accounts/missing/login-pty", map[string]any{"confirm": true}); code != http.StatusNotFound {
		t.Fatalf("expected 404 account not found, got %d: %v", code, body)
	}
	if code, body := do(t, srv, http.MethodGet, "/accounts/missing/login-pty/pty-none", nil); code != http.StatusNotFound {
		t.Fatalf("expected 404 session not found, got %d: %v", code, body)
	}

	if runtime.GOOS != "linux" {
		return
	}
	cmd := exec.Command("/bin/sh", "-c", "printf 'PTY_OK %s\\n' 'https://accounts.google.com/o/oauth2/auth'")
	ptmx, err := startCommandInPTY(cmd, 80, 24)
	if err != nil {
		t.Fatalf("startCommandInPTY: %v", err)
	}
	defer ptmx.Close()
	if err := setPTYSize(ptmx, 100, 30); err != nil {
		t.Fatalf("setPTYSize: %v", err)
	}
	out, _ := io.ReadAll(ptmx)
	_ = cmd.Wait()
	if !strings.Contains(string(out), "PTY_OK") {
		t.Fatalf("unexpected PTY output: %q", string(out))
	}
}
