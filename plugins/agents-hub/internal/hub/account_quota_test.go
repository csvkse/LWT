package hub

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/agents-hub/internal/store"
)

const (
	quotaMockClaudeToken = "mock-claude-token-12345"
	quotaMockCodexToken  = "mock-codex-token-67890"
	quotaMockAgyToken    = "mock-agy-token-abcde"
	quotaMockEmail       = "alice@example.test"
	quotaMockUpstreamRaw = "UPSTREAM_RAW_MARKER_DO_NOT_ECHO"
)

func useQuotaEndpoints(t *testing.T, claudeURL, codexURL string) {
	t.Helper()
	oldClaude, oldCodex, oldClient := claudeQuotaEndpoint, codexQuotaEndpoint, quotaHTTPClient
	if claudeURL != "" {
		claudeQuotaEndpoint = claudeURL
	}
	if codexURL != "" {
		codexQuotaEndpoint = codexURL
	}
	t.Cleanup(func() {
		claudeQuotaEndpoint = oldClaude
		codexQuotaEndpoint = oldCodex
		quotaHTTPClient = oldClient
	})
}

func writeClaudeQuotaCred(t *testing.T, home, token, email string, expiresAt time.Time) {
	t.Helper()
	body := map[string]any{
		"claudeAiOauth": map[string]any{
			"accessToken":  token,
			"expiresAt":    expiresAt.UnixMilli(),
			"refreshToken": "mock-refresh-token-claude",
		},
		"email": email,
	}
	raw, _ := json.Marshal(body)
	writeCredentialFile(t, filepath.Join(home, ".claude", ".credentials.json"), string(raw))
}

func writeCodexQuotaCred(t *testing.T, home, accessToken, accountHeader string) {
	t.Helper()
	body := map[string]any{
		"auth_mode": "chatgpt",
		"tokens": map[string]any{
			"access_token":  accessToken,
			"refresh_token": "mock-refresh-token-codex",
			"account_id":    accountHeader,
		},
		"email": quotaMockEmail,
	}
	raw, _ := json.Marshal(body)
	writeCredentialFile(t, filepath.Join(home, ".codex", "auth.json"), string(raw))
}

func writeAgyQuotaCred(t *testing.T, home string, expiresAt time.Time) {
	t.Helper()
	future := expiresAt.Unix()
	body := fmt.Sprintf(`{"token":{"access_token":%q,"expiry":%d},"expiry":%d,"id_token_email":%q}`,
		quotaMockAgyToken, future, future, quotaMockEmail)
	writeCredentialFile(t, filepath.Join(home, ".gemini", "antigravity-cli", agyCredentialFilename), body)
}

func writeFakeAgyCLI(t *testing.T, home, scriptBody string) {
	t.Helper()
	dir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "agy"), []byte("#!/bin/sh\n"+scriptBody+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func doQuotaRaw(t *testing.T, srv *Server, body any) (int, string, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/accounts/quota", bytes.NewReader(raw))
	req.Header.Set("X-CloudCLI-Bridge-Token", testToken)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	text := rec.Body.String()
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, text, out
}

func quotaResultOf(t *testing.T, body map[string]any, agent string) map[string]any {
	t.Helper()
	results, _ := body["results"].(map[string]any)
	entry, _ := results[agent].(map[string]any)
	if entry == nil {
		t.Fatalf("missing result for %s in %v", agent, body)
	}
	return entry
}

func quotaWindowsOf(t *testing.T, entry map[string]any) []map[string]any {
	t.Helper()
	arr, _ := entry["windows"].([]any)
	out := make([]map[string]any, 0, len(arr))
	for _, item := range arr {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func TestClaudeQuotaSuccessAndRedaction(t *testing.T) {
	srv, home := newAccountTestServer(t)
	writeClaudeQuotaCred(t, home, quotaMockClaudeToken, quotaMockEmail, time.Now().Add(2*time.Hour))

	resetAt := time.Now().Add(4 * time.Hour).UTC().Format(time.RFC3339)
	var gotAuth, gotVersion, gotBeta, gotUA, gotAccept string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotVersion = r.Header.Get("anthropic-version")
		gotBeta = r.Header.Get("anthropic-beta")
		gotUA = r.Header.Get("User-Agent")
		gotAccept = r.Header.Get("Accept")
		_, _ = io.WriteString(w, `{
			"five_hour":{"utilization":12.5,"resets_at":"`+resetAt+`"},
			"seven_day":{"utilization":30,"resets_at":"`+resetAt+`"},
			"unknown_field":{"raw":"`+quotaMockUpstreamRaw+`"}
		}`)
	}))
	defer upstream.Close()
	useQuotaEndpoints(t, upstream.URL, "")

	code, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
	if code != http.StatusOK {
		t.Fatalf("status = %d body=%s", code, rawBody)
	}
	if gotAuth != "Bearer "+quotaMockClaudeToken || gotVersion != "2023-06-01" || gotBeta != "oauth-2025-04-20" || gotUA != "agents-hub/lwt" || gotAccept != "application/json" {
		t.Fatalf("unexpected headers: auth=%q version=%q beta=%q ua=%q accept=%q", gotAuth, gotVersion, gotBeta, gotUA, gotAccept)
	}
	entry := quotaResultOf(t, body, "claude")
	if entry["state"] != "ok" || entry["source"] != "quota_api" {
		t.Fatalf("unexpected result: %v", entry)
	}
	windows := quotaWindowsOf(t, entry)
	if len(windows) != 2 {
		t.Fatalf("windows = %d, want 2", len(windows))
	}
	if windows[0]["id"] != "five_hour" || windows[0]["label"] != "5 小时" || windows[0]["usedPercent"].(float64) != 12.5 || windows[0]["remainingPercent"].(float64) != 87.5 {
		t.Fatalf("window[0] = %v", windows[0])
	}
	if windows[1]["id"] != "seven_day" || windows[1]["usedPercent"].(float64) != 30 {
		t.Fatalf("window[1] = %v", windows[1])
	}
	for _, secret := range []string{quotaMockClaudeToken, quotaMockEmail, quotaMockUpstreamRaw, "mock-refresh-token-claude"} {
		if strings.Contains(rawBody, secret) {
			t.Fatalf("response leaked sensitive value %q: %s", secret, rawBody)
		}
	}
}

func TestCodexQuotaSuccessAndRedaction(t *testing.T) {
	srv, home := newAccountTestServer(t)
	const chatgptAccountID = "chatgpt-acct-secret-xyz"
	writeCodexQuotaCred(t, home, quotaMockCodexToken, chatgptAccountID)

	resetUnix := time.Now().Add(3 * time.Hour).Unix()
	var gotAuth, gotAccountHeader string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotAccountHeader = r.Header.Get("ChatGPT-Account-Id")
		_, _ = io.WriteString(w, fmt.Sprintf(`{
			"plan_type":"plus",
			"rate_limit":{
				"primary_window":{"used_percent":40,"reset_at":%d},
				"secondary_window":{"utilization":15,"reset_after_seconds":3600}
			},
			"raw_note":%q
		}`, resetUnix, quotaMockUpstreamRaw))
	}))
	defer upstream.Close()
	useQuotaEndpoints(t, "", upstream.URL)

	code, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "codex", "force": true})
	if code != http.StatusOK {
		t.Fatalf("status = %d body=%s", code, rawBody)
	}
	if gotAuth != "Bearer "+quotaMockCodexToken || gotAccountHeader != chatgptAccountID {
		t.Fatalf("unexpected headers auth=%q acct=%q", gotAuth, gotAccountHeader)
	}
	entry := quotaResultOf(t, body, "codex")
	if entry["state"] != "ok" || entry["source"] != "quota_api" {
		t.Fatalf("unexpected result: %v", entry)
	}
	windows := quotaWindowsOf(t, entry)
	if len(windows) != 2 || windows[0]["label"] != "主窗口" || windows[1]["label"] != "次窗口" {
		t.Fatalf("windows = %v", windows)
	}
	if windows[0]["usedPercent"].(float64) != 40 || windows[1]["usedPercent"].(float64) != 15 {
		t.Fatalf("unexpected percents: %v", windows)
	}
	for _, secret := range []string{quotaMockCodexToken, chatgptAccountID, quotaMockEmail, quotaMockUpstreamRaw} {
		if strings.Contains(rawBody, secret) {
			t.Fatalf("response leaked sensitive value %q: %s", secret, rawBody)
		}
	}
}

func TestParseQuotaBodiesTolerance(t *testing.T) {
	now := time.Now()
	claudeJSON := []byte(`{"five_hour":{"utilization":null},"seven_day":{"utilization":250,"resets_at":"2030-01-01T00:00:00Z"}}`)
	windows, ok := parseClaudeQuotaBody(claudeJSON, now)
	if !ok || len(windows) != 1 || windows[0].ID != "seven_day" || windows[0].UsedPercent != 100 || windows[0].RemainingPercent != 0 {
		t.Fatalf("claude clamp failed: ok=%v windows=%v", ok, windows)
	}
	negWindows, ok := parseClaudeQuotaBody([]byte(`{"five_hour":{"utilization":-12.5}}`), now)
	if !ok || len(negWindows) != 1 || negWindows[0].UsedPercent != 0 || negWindows[0].RemainingPercent != 100 {
		t.Fatalf("claude negative clamp failed: %v", negWindows)
	}
	if _, ok := parseClaudeQuotaBody([]byte(`not json`), now); ok {
		t.Fatal("invalid claude JSON should not parse")
	}
	if _, ok := parseClaudeQuotaBody([]byte(`{"five_hour":null,"seven_day":{}}`), now); ok {
		t.Fatal("empty claude windows should not parse")
	}

	resetUnix := now.Add(2 * time.Hour).Unix()
	codex := []byte(fmt.Sprintf(`{
		"primary":{"used_percent":45,"reset_at":"2030-01-02T00:00:00Z"},
		"secondary":{"used_percent":null},
		"rate_limit":{"primary_window":null,"secondary_window":{"used_percent":20,"reset_at":%d}}
	}`, resetUnix))
	codexWindows, ok := parseCodexQuotaBody(codex, now)
	if !ok || len(codexWindows) != 2 {
		t.Fatalf("codex parse failed: ok=%v windows=%v", ok, codexWindows)
	}
	if codexWindows[1].ID != "secondary" || codexWindows[1].UsedPercent != 20 || codexWindows[1].ResetsAt == "" {
		t.Fatalf("codex secondary window = %v", codexWindows[1])
	}
	if _, ok := parseCodexQuotaBody([]byte(`{"rate_limit":{"primary_window":null}}`), now); ok {
		t.Fatal("codex empty windows should not parse")
	}
}

func TestQuotaErrorMapping(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		retryAfter string
		body       string
		wantState  string
		wantRetry  int64
	}{
		{"unauthorized", http.StatusUnauthorized, "", `{}`, quotaStateRevoked, 0},
		{"forbidden", http.StatusForbidden, "", `{}`, quotaStateRevoked, 0},
		{"rate limited", http.StatusTooManyRequests, "120", `{}`, quotaStateRateLimited, 120},
		{"server error", http.StatusInternalServerError, "", `{}`, quotaStateNetworkError, 0},
		{"bad json", http.StatusOK, "", `not-json`, quotaStateParseError, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, home := newAccountTestServer(t)
			writeClaudeQuotaCred(t, home, quotaMockClaudeToken, quotaMockEmail, time.Now().Add(time.Hour))
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.retryAfter != "" {
					w.Header().Set("Retry-After", tc.retryAfter)
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer upstream.Close()
			useQuotaEndpoints(t, upstream.URL, "")

			code, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
			if code != http.StatusOK {
				t.Fatalf("status = %d body=%s", code, rawBody)
			}
			entry := quotaResultOf(t, body, "claude")
			if entry["state"] != tc.wantState {
				t.Fatalf("state = %v, want %s (body=%s)", entry["state"], tc.wantState, rawBody)
			}
			if tc.wantRetry > 0 && entry["retryAfterSeconds"].(float64) != float64(tc.wantRetry) {
				t.Fatalf("retryAfterSeconds = %v, want %d", entry["retryAfterSeconds"], tc.wantRetry)
			}
			if len(quotaWindowsOf(t, entry)) != 0 {
				t.Fatalf("error result must not contain windows: %v", entry)
			}
		})
	}

	t.Run("timeout", func(t *testing.T) {
		srv, home := newAccountTestServer(t)
		writeClaudeQuotaCred(t, home, quotaMockClaudeToken, quotaMockEmail, time.Now().Add(time.Hour))
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-time.After(3 * time.Second):
			}
		}))
		defer upstream.Close()
		useQuotaEndpoints(t, upstream.URL, "")
		quotaHTTPClient = &http.Client{Timeout: 80 * time.Millisecond}

		_, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
		entry := quotaResultOf(t, body, "claude")
		if entry["state"] != quotaStateNetworkError {
			t.Fatalf("state = %v, want network_error (body=%s)", entry["state"], rawBody)
		}
	})
}

func TestQuotaLocalCredentialStates(t *testing.T) {
	t.Run("expired claude does not call upstream", func(t *testing.T) {
		srv, home := newAccountTestServer(t)
		writeClaudeQuotaCred(t, home, quotaMockClaudeToken, quotaMockEmail, time.Now().Add(-time.Hour))
		var calls atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			_, _ = io.WriteString(w, `{"five_hour":{"utilization":1}}`)
		}))
		defer upstream.Close()
		useQuotaEndpoints(t, upstream.URL, "")

		_, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
		entry := quotaResultOf(t, body, "claude")
		if entry["state"] != quotaStateExpired || calls.Load() != 0 {
			t.Fatalf("state=%v calls=%d body=%s", entry["state"], calls.Load(), rawBody)
		}
		for _, secret := range []string{quotaMockClaudeToken, quotaMockEmail} {
			if strings.Contains(rawBody, secret) {
				t.Fatalf("expired response leaked %q: %s", secret, rawBody)
			}
		}
	})

	t.Run("missing credential", func(t *testing.T) {
		srv, _ := newAccountTestServer(t)
		_, _, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
		if quotaResultOf(t, body, "claude")["state"] != quotaStateMissing {
			t.Fatalf("expected missing: %v", body)
		}
	})

	t.Run("codex api key", func(t *testing.T) {
		srv, home := newAccountTestServer(t)
		writeCredentialFile(t, filepath.Join(home, ".codex", "auth.json"), `{"OPENAI_API_KEY":"sk-test-secret-key"}`)
		_, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "codex", "force": true})
		if quotaResultOf(t, body, "codex")["state"] != quotaStateAPIKey {
			t.Fatalf("expected api_key: %s", rawBody)
		}
		if strings.Contains(rawBody, "sk-test-secret-key") {
			t.Fatalf("api key leaked: %s", rawBody)
		}
	})

	t.Run("cmdc unsupported", func(t *testing.T) {
		srv, home := newAccountTestServer(t)
		writeCredentialFile(t, filepath.Join(home, ".commandcode", "auth.json"), `{"apiKey":"mock-cmdc-secret"}`)
		_, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "cmdc", "force": true})
		entry := quotaResultOf(t, body, "cmdc")
		if entry["state"] != quotaStateUnsupported || !strings.Contains(fmt.Sprint(entry["reason"]), "Command Code") {
			t.Fatalf("unexpected cmdc result: %s", rawBody)
		}
	})

	t.Run("agy fake cli ok then unparseable", func(t *testing.T) {
		srv, home := newAccountTestServer(t)
		writeAgyQuotaCred(t, home, time.Now().Add(2*time.Hour))
		writeFakeAgyCLI(t, home, `printf '%s' '{"windows":[{"name":"Session","used_percent":25,"reset_after_seconds":1800}]}'`)

		_, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "agy", "force": true})
		entry := quotaResultOf(t, body, "agy")
		if entry["state"] != quotaStateOK || entry["source"] != "cli" {
			t.Fatalf("expected ok cli: %s", rawBody)
		}
		windows := quotaWindowsOf(t, entry)
		if len(windows) != 1 || windows[0]["usedPercent"].(float64) != 25 || windows[0]["label"] != "Session" {
			t.Fatalf("unexpected agy windows: %v", windows)
		}
		if strings.Contains(rawBody, quotaMockAgyToken) || strings.Contains(rawBody, quotaMockEmail) {
			t.Fatalf("agy response leaked sensitive value: %s", rawBody)
		}

		writeFakeAgyCLI(t, home, `echo "not json `+quotaMockUpstreamRaw+`"`)
		_, rawBody, body = doQuotaRaw(t, srv, map[string]any{"agent": "agy", "force": true})
		entry = quotaResultOf(t, body, "agy")
		if entry["state"] != quotaStateUnsupported {
			t.Fatalf("expected unsupported: %s", rawBody)
		}
		if strings.Contains(rawBody, quotaMockUpstreamRaw) {
			t.Fatalf("agy raw stdout leaked: %s", rawBody)
		}
	})

	t.Run("agy expired does not run cli", func(t *testing.T) {
		srv, home := newAccountTestServer(t)
		writeAgyQuotaCred(t, home, time.Now().Add(-time.Hour))
		writeFakeAgyCLI(t, home, `echo "SHOULD_NOT_RUN" >&2; printf '%s' '{"windows":[{"used_percent":1}]}'`)
		_, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "agy", "force": true})
		if quotaResultOf(t, body, "agy")["state"] != quotaStateExpired {
			t.Fatalf("expected expired: %s", rawBody)
		}
	})
}

func TestQuotaSingleFlightCacheAndForce(t *testing.T) {
	srv, home := newAccountTestServer(t)
	writeClaudeQuotaCred(t, home, quotaMockClaudeToken, quotaMockEmail, time.Now().Add(time.Hour))
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		time.Sleep(250 * time.Millisecond)
		_, _ = io.WriteString(w, `{"five_hour":{"utilization":10}}`)
	}))
	defer upstream.Close()
	useQuotaEndpoints(t, upstream.URL, "")

	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan string, 5)
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			code, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
			if code != http.StatusOK || quotaResultOf(t, body, "claude")["state"] != quotaStateOK {
				errs <- fmt.Sprintf("code=%d body=%s", code, rawBody)
			}
		}()
	}
	close(start)
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent request failed: %s", e)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("single-flight upstream calls = %d, want 1", got)
	}

	_, _, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": false})
	entry := quotaResultOf(t, body, "claude")
	if entry["state"] != quotaStateOK || entry["cached"] != true {
		t.Fatalf("expected cached hit: %v", entry)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("cache hit triggered upstream call, calls=%d", got)
	}

	_, _, body = doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
	if quotaResultOf(t, body, "claude")["cached"] == true {
		t.Fatal("force=true must bypass cache")
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("force=true upstream calls = %d, want 2", got)
	}
}

func TestQuotaRateLimitedNotCached(t *testing.T) {
	srv, home := newAccountTestServer(t)
	writeClaudeQuotaCred(t, home, quotaMockClaudeToken, quotaMockEmail, time.Now().Add(time.Hour))
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer upstream.Close()
	useQuotaEndpoints(t, upstream.URL, "")

	for i := 0; i < 2; i++ {
		_, _, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude"})
		if quotaResultOf(t, body, "claude")["state"] != quotaStateRateLimited {
			t.Fatalf("expected rate_limited: %v", body)
		}
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("rate_limited must not be cached, calls=%d", got)
	}
}

func TestQuotaReadOnlyAndNoCredentialMutation(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	srv, _ := newTestServer(t) // default allowWrites=false
	credPath := filepath.Join(home, ".claude", ".credentials.json")
	writeClaudeQuotaCred(t, home, quotaMockClaudeToken, quotaMockEmail, time.Now().Add(time.Hour))
	before, err := os.ReadFile(credPath)
	if err != nil {
		t.Fatal(err)
	}
	beforeInfo, err := os.Stat(credPath)
	if err != nil {
		t.Fatal(err)
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"five_hour":{"utilization":5}}`)
	}))
	defer upstream.Close()
	useQuotaEndpoints(t, upstream.URL, "")

	code, rawBody, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "force": true})
	if code != http.StatusOK || quotaResultOf(t, body, "claude")["state"] != quotaStateOK {
		t.Fatalf("read-only quota query failed: code=%d body=%s", code, rawBody)
	}
	after, err := os.ReadFile(credPath)
	if err != nil {
		t.Fatal(err)
	}
	afterInfo, err := os.Stat(credPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) || !beforeInfo.ModTime().Equal(afterInfo.ModTime()) {
		t.Fatal("quota query must not modify credential file")
	}
}

func TestQuotaValidationAndAccountSnapshot(t *testing.T) {
	srv, _ := newAccountTestServer(t)

	if code, _, _ := doQuotaRaw(t, srv, map[string]any{"agent": "bogus"}); code != http.StatusBadRequest {
		t.Fatalf("invalid agent code = %d, want 400", code)
	}
	if code, _, body := doQuotaRaw(t, srv, map[string]any{"agent": "claude", "accountId": "nope"}); code != http.StatusNotFound || body["code"] != "ACCOUNT_NOT_FOUND" {
		t.Fatalf("missing account code = %d body=%v", code, body)
	}

	state := store.AccountsState{
		Version:       1,
		ActiveByAgent: map[string]string{},
		Accounts: []store.Account{{
			ID: "acc1", Agent: "claude", Label: "Acc 1", HasSnapshot: true, SnapshotVersion: 1,
		}},
	}
	if err := srv.store.SaveAccounts(state); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := doQuotaRaw(t, srv, map[string]any{"agent": "codex", "accountId": "acc1"}); code != http.StatusNotFound {
		t.Fatalf("mismatched agent/account code = %d, want 404", code)
	}
	// No snapshot yet -> reported as missing.
	_, _, body := doQuotaRaw(t, srv, map[string]any{"accountId": "acc1"})
	entry := quotaResultOf(t, body, "claude")
	if entry["state"] != quotaStateMissing || entry["accountId"] != "acc1" {
		t.Fatalf("expected missing snapshot result: %v", entry)
	}

	credJSON := []byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"expiresAt":%d}}`,
		quotaMockClaudeToken, time.Now().Add(time.Hour).UnixMilli()))
	if err := srv.writeAccountSnapshot("claude", "acc1", "active", map[string][]byte{".credentials.json": credJSON}); err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"five_hour":{"utilization":22}}`)
	}))
	defer upstream.Close()
	useQuotaEndpoints(t, upstream.URL, "")
	code, rawBody, body := doQuotaRaw(t, srv, map[string]any{"accountId": "acc1", "force": true})
	if code != http.StatusOK {
		t.Fatalf("snapshot query code = %d body=%s", code, rawBody)
	}
	entry = quotaResultOf(t, body, "claude")
	if entry["state"] != quotaStateOK || entry["accountId"] != "acc1" {
		t.Fatalf("snapshot query result: %v", entry)
	}
	if strings.Contains(rawBody, quotaMockClaudeToken) {
		t.Fatalf("snapshot query leaked token: %s", rawBody)
	}
}
