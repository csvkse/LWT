package mcpconfig

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/ui-assistant/internal/store"
)

func newTestStore(t *testing.T) (*Store, *store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	return New(st), st, dir
}

func validStdio(id string) ServerInput {
	return ServerInput{
		ID:        id,
		Name:      "Playwright MCP",
		Transport: "stdio",
		Command:   "npx",
		Args:      []string{"-y", "@playwright/mcp@latest"},
		Env:       map[string]string{"MCP_TOKEN": "test-secret-env-value-0123"},
	}
}

func validHTTP(id string) ServerInput {
	return ServerInput{
		ID:        id,
		Name:      "Docs MCP",
		Transport: "http",
		URL:       "https://mcp.example.com/mcp",
		Headers:   map[string]string{"Authorization": "Bearer test-secret-header-value-0123"},
	}
}

func TestNormalizeValidation(t *testing.T) {
	cases := []struct {
		name string
		snap Snapshot
		ok   bool
	}{
		{"wrong source", Snapshot{Source: "manual", Servers: []ServerInput{validStdio("a")}}, false},
		{"bad id", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "bad id!", Name: "x", Transport: "stdio", Command: "npx"}}}, false},
		{"duplicate id", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{validStdio("dup"), validStdio("dup")}}, false},
		{"bad transport", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "smtp", URL: "https://mcp.example.com"}}}, false},
		{"stdio missing command", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio"}}}, false},
		{"stdio shell metachar", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx;rm"}}}, false},
		{"stdio command with space", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx --yes"}}}, false},
		{"stdio with url", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx", URL: "https://mcp.example.com"}}}, false},
		{"http public over http", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http", URL: "http://mcp.example.com/mcp"}}}, false},
		{"http bad scheme", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http", URL: "ftp://mcp.example.com/mcp"}}}, false},
		{"http with credentials", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http", URL: "https://user:pass@mcp.example.com/mcp"}}}, false},
		{"http missing url", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http"}}}, false},
		{"http with command", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http", URL: "https://mcp.example.com", Command: "npx"}}}, false},
		{"loopback http allowed", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http", URL: "http://localhost:18093/mcp"}}}, true},
		{"sse https allowed", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "sse", URL: "https://mcp.example.com/sse"}}}, true},
		{"bad env key", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx", Env: map[string]string{"1BAD": "v"}}}}, false},
		{"env value with NUL", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx", Env: map[string]string{"OK": "a\x00b"}}}}, false},
		{"header value newline", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http", URL: "https://mcp.example.com", Headers: map[string]string{"X-Test": "a\r\nb"}}}}, false},
		{"header bad key", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "http", URL: "https://mcp.example.com", Headers: map[string]string{"Bad Header": "v"}}}}, false},
		{"empty name", Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: " ", Transport: "stdio", Command: "npx"}}}, false},
		{"empty snapshot", Snapshot{Source: SourceAgentsHub, Servers: nil}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := Normalize(tc.snap)
			if tc.ok && err != nil {
				t.Fatalf("expected valid, got %v", err)
			}
			if !tc.ok {
				var verr *ValidationError
				if !errors.As(err, &verr) {
					t.Fatalf("expected ValidationError, got %v", err)
				}
			}
		})
	}
}

func TestNormalizeLimits(t *testing.T) {
	tooMany := make([]ServerInput, 0, MaxServers+1)
	for i := 0; i <= MaxServers; i++ {
		tooMany = append(tooMany, validStdio("srv-"+strings.Repeat("a", 1)+string(rune('a'+i%26))+string(rune('0'+i/26))))
	}
	if _, _, err := Normalize(Snapshot{Source: SourceAgentsHub, Servers: tooMany}); err == nil {
		t.Fatal("expected too many servers rejection")
	}

	manyArgs := make([]string, MaxArgs+1)
	for i := range manyArgs {
		manyArgs[i] = "arg"
	}
	if _, _, err := Normalize(Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx", Args: manyArgs}}}); err == nil {
		t.Fatal("expected too many args rejection")
	}

	manyEnv := make(map[string]string)
	for i := 0; i < MaxEnvEntries+1; i++ {
		manyEnv["ENV_"+string(rune('A'+i%26))+string(rune('a'+i/26))] = "v"
	}
	if _, _, err := Normalize(Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx", Env: manyEnv}}}); err == nil {
		t.Fatal("expected too many env entries rejection")
	}

	bigArgs := make([]string, MaxArgs)
	for i := range bigArgs {
		bigArgs[i] = strings.Repeat("x", MaxArgBytes)
	}
	if _, _, err := Normalize(Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{{ID: "a", Name: "x", Transport: "stdio", Command: "npx", Args: bigArgs}}}); err == nil {
		t.Fatal("expected total snapshot size rejection")
	}
}

func TestSyncPersistenceSecretsIsolationAndIdempotency(t *testing.T) {
	mcpStore, st, dir := newTestStore(t)
	snap := Snapshot{
		Source:   SourceAgentsHub,
		Revision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Servers:  []ServerInput{validStdio("browser"), validHTTP("docs")},
	}
	res, err := mcpStore.Sync(snap)
	if err != nil {
		t.Fatalf("Sync: %v", err)
	}
	if !res.Changed || res.Saved != 2 || res.Removed != 0 {
		t.Fatalf("unexpected sync result: %+v", res)
	}
	if len(res.Specs) != 2 {
		t.Fatalf("expected 2 specs, got %d", len(res.Specs))
	}

	registryBytes, err := os.ReadFile(filepath.Join(dir, FileName))
	if err != nil {
		t.Fatalf("read registry: %v", err)
	}
	registryText := string(registryBytes)
	for _, secret := range []string{"test-secret-env-value-0123", "test-secret-header-value-0123"} {
		if strings.Contains(registryText, secret) {
			t.Fatalf("registry file leaks secret value")
		}
	}
	if !strings.Contains(registryText, "MCP_TOKEN") || !strings.Contains(registryText, "Authorization") {
		t.Fatalf("registry should record secret key names: %s", registryText)
	}

	sealed, err := st.Vault().Get(SecretsSecretName)
	if err != nil {
		t.Fatalf("vault secrets missing: %v", err)
	}
	var stored map[string]ServerSecrets
	if err := json.Unmarshal([]byte(sealed), &stored); err != nil {
		t.Fatalf("decode vault secrets: %v", err)
	}
	if stored["browser"].Env["MCP_TOKEN"] != "test-secret-env-value-0123" {
		t.Fatal("vault env secret mismatch")
	}
	if stored["docs"].Headers["Authorization"] != "Bearer test-secret-header-value-0123" {
		t.Fatal("vault header secret mismatch")
	}
	rawEnc, err := os.ReadFile(filepath.Join(dir, SecretsSecretName+".enc"))
	if err != nil {
		t.Fatalf("read encrypted secrets: %v", err)
	}
	if strings.Contains(string(rawEnc), "test-secret-env-value-0123") || strings.Contains(string(rawEnc), "test-secret-header-value-0123") {
		t.Fatal("vault file stores plaintext secret")
	}
	if !strings.HasPrefix(string(rawEnc), "v1:") {
		t.Fatal("vault file should be encrypted")
	}

	// Same revision and same content -> unchanged.
	res2, err := mcpStore.Sync(snap)
	if err != nil {
		t.Fatalf("second Sync: %v", err)
	}
	if res2.Changed || res2.Saved != 0 || res2.Removed != 0 {
		t.Fatalf("expected unchanged, got %+v", res2)
	}

	// Replacement snapshot removes docs and its secrets.
	next := Snapshot{
		Source:   SourceAgentsHub,
		Revision: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		Servers:  []ServerInput{validStdio("browser")},
	}
	res3, err := mcpStore.Sync(next)
	if err != nil {
		t.Fatalf("replacement Sync: %v", err)
	}
	if !res3.Changed || res3.Saved != 1 || res3.Removed != 1 {
		t.Fatalf("unexpected replacement result: %+v", res3)
	}
	_, sec, err := mcpStore.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if _, exists := sec["docs"]; exists {
		t.Fatal("removed server secrets should be deleted")
	}
	if _, exists := sec["browser"]; !exists {
		t.Fatal("kept server secrets missing")
	}
}

func TestSyncEmptyRevisionAndClear(t *testing.T) {
	mcpStore, st, dir := newTestStore(t)
	res, err := mcpStore.Sync(Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{validStdio("browser")}})
	if err != nil {
		t.Fatalf("Sync: %v", err)
	}
	reg, _, err := mcpStore.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !strings.HasPrefix(reg.Revision, "sha256:") || len(reg.Revision) != len("sha256:")+64 {
		t.Fatalf("expected computed sha256 revision, got %q", reg.Revision)
	}
	if !res.Changed {
		t.Fatal("first sync should change")
	}

	removed, err := mcpStore.Clear()
	if err != nil {
		t.Fatalf("Clear: %v", err)
	}
	if removed != 1 {
		t.Fatalf("expected removed=1, got %d", removed)
	}
	if _, err := os.Stat(filepath.Join(dir, FileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("registry file should be removed, err=%v", err)
	}
	if st.Vault().Has(SecretsSecretName) {
		t.Fatal("vault secrets should be removed")
	}
	removed, err = mcpStore.Clear()
	if err != nil {
		t.Fatalf("second Clear: %v", err)
	}
	if removed != 0 {
		t.Fatalf("expected removed=0 on idempotent clear, got %d", removed)
	}
}

func TestSyncCorruptRegistryFails(t *testing.T) {
	mcpStore, _, dir := newTestStore(t)
	if err := os.WriteFile(filepath.Join(dir, FileName), []byte("{not-json"), 0o600); err != nil {
		t.Fatalf("write corrupt registry: %v", err)
	}
	if _, err := mcpStore.Sync(Snapshot{Source: SourceAgentsHub, Servers: []ServerInput{validStdio("a")}}); err == nil {
		t.Fatal("expected error for corrupt registry")
	}
}
