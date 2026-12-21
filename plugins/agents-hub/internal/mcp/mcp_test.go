package mcp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newTestStore(t *testing.T) *Store {
	t.Helper()
	st, err := OpenStore(t.TempDir())
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	return st
}

func bindAll(st *Store, mcpID string, agents ...string) error {
	cat, err := st.LoadWithSecrets()
	if err != nil {
		return err
	}
	cat.Bindings[mcpID] = agents
	for _, srv := range Presets() {
		if srv.ID == mcpID {
			// presets are read-only helpers; nothing to persist here
		}
	}
	if _, ok := findServer(cat, mcpID); !ok {
		if _, err := st.SaveServer(Server{ID: mcpID, Transport: transportStdio, Command: "npx", Args: []string{"-y", "demo"}}); err != nil {
			return err
		}
		cat, err = st.LoadWithSecrets()
		if err != nil {
			return err
		}
		cat.Bindings[mcpID] = agents
	}
	return st.SaveCatalog(cat)
}

func TestSaveLoadRedactsAndPreservesSecrets(t *testing.T) {
	st := newTestStore(t)
	saved, err := st.SaveServer(Server{
		ID:          "secure-api",
		Name:        "Secure API",
		Transport:   transportHTTP,
		URL:         "https://example.com/mcp",
		Headers:     map[string]string{"Authorization": "Bearer super-secret-token", "X-Trace": "plain"},
	})
	if err != nil {
		t.Fatalf("SaveServer: %v", err)
	}
	if !saved.HasSecret {
		t.Fatalf("expected HasSecret on saved view")
	}
	if saved.Headers["Authorization"] != "***" {
		t.Fatalf("expected redacted header, got %q", saved.Headers["Authorization"])
	}
	if saved.Headers["X-Trace"] != "plain" {
		t.Fatalf("non-secret header changed: %q", saved.Headers["X-Trace"])
	}

	// Disk files: catalog must not contain the real secret; secrets file must.
	catRaw, err := os.ReadFile(filepath.Join(st.dir, serversFile))
	if err != nil {
		t.Fatalf("read catalog: %v", err)
	}
	if strings.Contains(string(catRaw), "super-secret-token") {
		t.Fatalf("secret leaked into mcp_servers.json")
	}
	secRaw, err := os.ReadFile(filepath.Join(st.dir, secretsFile))
	if err != nil {
		t.Fatalf("read secrets: %v", err)
	}
	if !strings.Contains(string(secRaw), "super-secret-token") {
		t.Fatalf("secret missing from mcp_secrets.json")
	}

	pub, err := st.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if pub.Servers[0].Headers["Authorization"] != "***" || !pub.Servers[0].HasSecret {
		t.Fatalf("public load did not redact: %+v", pub.Servers[0])
	}

	// Re-save with the redaction sentinel: the real stored secret survives.
	if _, err := st.SaveServer(Server{
		ID:        "secure-api",
		Name:      "Secure API 2",
		Transport: transportHTTP,
		URL:       "https://example.com/mcp",
		Headers:   map[string]string{"Authorization": "***", "X-Trace": "plain"},
	}); err != nil {
		t.Fatalf("re-save: %v", err)
	}
	full, err := st.LoadWithSecrets()
	if err != nil {
		t.Fatalf("LoadWithSecrets: %v", err)
	}
	srv, _ := findServer(full, "secure-api")
	if srv.Headers["Authorization"] != "Bearer super-secret-token" {
		t.Fatalf("secret lost after *** resubmit: got %q", srv.Headers["Authorization"])
	}
	if srv.Name != "Secure API 2" {
		t.Fatalf("update not applied: name=%q", srv.Name)
	}
}

func TestImportJSONWrappedAndFlat(t *testing.T) {
	wrapped := []byte(`{
		"mcpServers": {
			"alpha": {"command": "npx", "args": ["-y", "alpha-mcp"]},
			"beta": {"type": "http", "url": "https://example.com/beta"}
		}
	}`)
	servers, err := ImportJSON(wrapped)
	if err != nil {
		t.Fatalf("ImportJSON wrapped: %v", err)
	}
	if len(servers) != 2 {
		t.Fatalf("expected 2 servers, got %d", len(servers))
	}
	byID := map[string]Server{}
	for _, srv := range servers {
		byID[srv.ID] = srv
	}
	if byID["alpha"].Transport != transportStdio || byID["alpha"].Command != "npx" {
		t.Fatalf("alpha parsed wrong: %+v", byID["alpha"])
	}
	if byID["beta"].Transport != transportHTTP || byID["beta"].URL != "https://example.com/beta" {
		t.Fatalf("beta parsed wrong: %+v", byID["beta"])
	}

	flat := []byte(`{
		"gamma": {"command": "node", "args": ["server.js"], "env": {"API_KEY": "inline-secret"}},
		"delta": {"type": "sse", "url": "https://example.com/sse"}
	}`)
	flatServers, err := ImportJSON(flat)
	if err != nil {
		t.Fatalf("ImportJSON flat: %v", err)
	}
	if len(flatServers) != 2 {
		t.Fatalf("expected 2 flat servers, got %d", len(flatServers))
	}
	for _, srv := range flatServers {
		if srv.ID == "gamma" && srv.Env["API_KEY"] != "inline-secret" {
			t.Fatalf("gamma env not parsed: %+v", srv.Env)
		}
		if srv.ID == "delta" && srv.Transport != transportSSE {
			t.Fatalf("delta transport wrong: %q", srv.Transport)
		}
	}
	if _, err := ImportJSON([]byte("not json")); err == nil {
		t.Fatalf("expected error on invalid JSON")
	}
}

func readJSONMap(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	out := map[string]any{}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal %s: %v", path, err)
	}
	return out
}

func TestSyncClaudeNonDestructiveAndRemoval(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	claudePath := filepath.Join(dir, ".claude.json")

	// Pre-existing config: unrelated top-level keys + a manual user MCP.
	seed := map[string]any{
		"theme": "dark",
		"mcpServers": map[string]any{
			"manual-user-mcp": map[string]any{"command": "python", "args": []string{"user.py"}},
		},
	}
	seedRaw, _ := json.MarshalIndent(seed, "", "  ")
	if err := os.WriteFile(claudePath, seedRaw, 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := st.SaveServer(Server{
		ID: "lwt-a", Transport: transportStdio, Command: "npx",
		Args: []string{"-y", "a-mcp"}, Env: map[string]string{"API_TOKEN": "secret-a", "MODE": "dev"},
	}); err != nil {
		t.Fatalf("save server: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["lwt-a"] = []string{"claude"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}

	targets := []AgentTarget{{ID: "claude", ConfigPath: claudePath, Format: formatJSONServers}}
	results, err := st.Sync(targets, map[string]bool{"claude": true}, false)
	if err != nil {
		t.Fatalf("Sync: %v", err)
	}
	if results[0].Status != "synced" {
		t.Fatalf("unexpected status: %+v", results[0])
	}

	doc := readJSONMap(t, claudePath)
	if doc["theme"] != "dark" {
		t.Fatalf("unrelated top-level key lost: %v", doc["theme"])
	}
	serversMap, _ := doc["mcpServers"].(map[string]any)
	if _, ok := serversMap["manual-user-mcp"]; !ok {
		t.Fatalf("manual user MCP was removed: %+v", serversMap)
	}
	entry, ok := serversMap["lwt-a"].(map[string]any)
	if !ok {
		t.Fatalf("managed server missing: %+v", serversMap)
	}
	if entry["command"] != "npx" {
		t.Fatalf("command wrong: %v", entry["command"])
	}
	env, _ := entry["env"].(map[string]any)
	if env["API_TOKEN"] != "secret-a" {
		t.Fatalf("real secret must be rendered into config: %v", env["API_TOKEN"])
	}

	// Unbind and sync again: managed entry is removed, manual entry survives.
	cat, _ = st.LoadWithSecrets()
	cat.Bindings["lwt-a"] = []string{}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	if _, err := st.Sync(targets, map[string]bool{"claude": true}, false); err != nil {
		t.Fatalf("second Sync: %v", err)
	}
	doc = readJSONMap(t, claudePath)
	serversMap, _ = doc["mcpServers"].(map[string]any)
	if _, ok := serversMap["lwt-a"]; ok {
		t.Fatalf("unchecked managed MCP was not removed: %+v", serversMap)
	}
	if _, ok := serversMap["manual-user-mcp"]; !ok {
		t.Fatalf("manual user MCP lost after removal: %+v", serversMap)
	}
	if doc["theme"] != "dark" {
		t.Fatalf("unrelated key lost after removal")
	}
}

func TestSyncOpenCodeMCPKey(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	openPath := filepath.Join(dir, "opencode.json")
	seed := `{
  "theme": "tokyonight",
  "mcp": {
    "manual-remote": {"type": "remote", "url": "https://example.com/manual", "enabled": true}
  }
}`
	if err := os.WriteFile(openPath, []byte(seed), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := st.SaveServer(Server{
		ID: "local-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "local-a-mcp"},
	}); err != nil {
		t.Fatalf("save local: %v", err)
	}
	if _, err := st.SaveServer(Server{
		ID: "remote-b", Transport: transportHTTP, URL: "https://example.com/remote-b",
		Headers: map[string]string{"X-Api-Key": "remote-secret"},
	}); err != nil {
		t.Fatalf("save remote: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["local-a"] = []string{"opencode"}
	cat.Bindings["remote-b"] = []string{"opencode"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}

	targets := []AgentTarget{{ID: "opencode", ConfigPath: openPath, Format: formatJSONMCP}}
	if _, err := st.Sync(targets, map[string]bool{"opencode": true}, false); err != nil {
		t.Fatalf("Sync: %v", err)
	}

	doc := readJSONMap(t, openPath)
	if doc["theme"] != "tokyonight" {
		t.Fatalf("unrelated key lost: %v", doc["theme"])
	}
	section, _ := doc["mcp"].(map[string]any)
	if _, ok := section["manual-remote"]; !ok {
		t.Fatalf("manual opencode MCP lost: %+v", section)
	}
	local, _ := section["local-a"].(map[string]any)
	if local["type"] != "local" || local["enabled"] != true {
		t.Fatalf("local entry wrong: %+v", local)
	}
	cmd, _ := local["command"].([]any)
	if len(cmd) != 3 || cmd[0] != "npx" {
		t.Fatalf("local command array wrong: %+v", cmd)
	}
	remote, _ := section["remote-b"].(map[string]any)
	if remote["type"] != "remote" || remote["url"] != "https://example.com/remote-b" || remote["enabled"] != true {
		t.Fatalf("remote entry wrong: %+v", remote)
	}

	// Unbind local-a only; remote-b stays.
	cat, _ = st.LoadWithSecrets()
	cat.Bindings["local-a"] = []string{}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	if _, err := st.Sync(targets, map[string]bool{"opencode": true}, false); err != nil {
		t.Fatalf("second Sync: %v", err)
	}
	doc = readJSONMap(t, openPath)
	section, _ = doc["mcp"].(map[string]any)
	if _, ok := section["local-a"]; ok {
		t.Fatalf("local-a not removed: %+v", section)
	}
	if _, ok := section["remote-b"]; !ok {
		t.Fatalf("remote-b should remain bound: %+v", section)
	}
	if _, ok := section["manual-remote"]; !ok {
		t.Fatalf("manual opencode MCP lost after removal")
	}
}

func TestSyncCodexTOMLPreservesUserContent(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	codexPath := filepath.Join(dir, "config.toml")
	seed := `model = "gpt-5"

[model_providers.gateway]
name = "Gateway"
base_url = "https://example.com/v1"
wire_api = "responses"
`
	if err := os.WriteFile(codexPath, []byte(seed), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := st.SaveServer(Server{
		ID: "codex-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "codex-a-mcp"},
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["codex-a"] = []string{"codex"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}

	targets := []AgentTarget{{ID: "codex", ConfigPath: codexPath, Format: formatTOMLServers}}
	if _, err := st.Sync(targets, map[string]bool{"codex": true}, false); err != nil {
		t.Fatalf("Sync: %v", err)
	}
	raw, _ := os.ReadFile(codexPath)
	text := string(raw)
	for _, needle := range []string{
		`model = "gpt-5"`,
		"[model_providers.gateway]",
		"base_url = \"https://example.com/v1\"",
		blockBegin, blockEnd,
		"[mcp_servers.codex-a]",
		`command = "npx"`,
	} {
		if !strings.Contains(text, needle) {
			t.Fatalf("expected %q in synced TOML:\n%s", needle, text)
		}
	}

	// Unbind: managed block disappears, user content intact.
	cat, _ = st.LoadWithSecrets()
	cat.Bindings["codex-a"] = []string{}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	if _, err := st.Sync(targets, map[string]bool{"codex": true}, false); err != nil {
		t.Fatalf("second Sync: %v", err)
	}
	raw, _ = os.ReadFile(codexPath)
	text = string(raw)
	if strings.Contains(text, blockBegin) || strings.Contains(text, "mcp_servers.codex-a") {
		t.Fatalf("managed block not removed:\n%s", text)
	}
	if !strings.Contains(text, "[model_providers.gateway]") || !strings.Contains(text, `model = "gpt-5"`) {
		t.Fatalf("user TOML content corrupted:\n%s", text)
	}
}

func TestPreviewMasksSecrets(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	claudePath := filepath.Join(dir, ".claude.json")

	if _, err := st.SaveServer(Server{
		ID: "secret-srv", Transport: transportStdio, Command: "npx",
		Args: []string{"-y", "secret-mcp"},
		Env:  map[string]string{"OPENAI_API_KEY": "sk-live-premium-secret", "LOG_LEVEL": "info"},
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["secret-srv"] = []string{"claude"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}

	targets := []AgentTarget{{ID: "claude", ConfigPath: claudePath, Format: formatJSONServers}}
	_, _, content, err := st.Preview("claude", targets, true)
	if err != nil {
		t.Fatalf("Preview: %v", err)
	}
	if strings.Contains(content, "sk-live-premium-secret") {
		t.Fatalf("preview leaked real secret:\n%s", content)
	}
	if !strings.Contains(content, "***") {
		t.Fatalf("preview did not mask secret with ***:\n%s", content)
	}
	if !strings.Contains(content, `"LOG_LEVEL": "info"`) {
		t.Fatalf("non-secret env missing from preview:\n%s", content)
	}
}

func TestPresetsAndDefaultTargets(t *testing.T) {
	presets := Presets()
	if len(presets) != 2 {
		t.Fatalf("expected 2 presets, got %d", len(presets))
	}
	ids := map[string]Server{}
	for _, p := range presets {
		ids[p.ID] = p
	}
	playwright, ok := ids["lwt-browser-playwright"]
	if !ok {
		t.Fatalf("missing playwright preset")
	}
	if playwright.Transport != transportStdio || playwright.Command != "npx" {
		t.Fatalf("playwright preset wrong: %+v", playwright)
	}
	joined := strings.Join(playwright.Args, " ")
	if !strings.Contains(joined, "@playwright/mcp@latest") || !strings.Contains(joined, "http://127.0.0.1:18093") {
		t.Fatalf("playwright args wrong: %v", playwright.Args)
	}
	devtools, ok := ids["lwt-browser-devtools"]
	if !ok {
		t.Fatalf("missing devtools preset")
	}
	if !strings.Contains(strings.Join(devtools.Args, " "), "chrome-devtools-mcp@latest") {
		t.Fatalf("devtools args wrong: %v", devtools.Args)
	}

	targets := DefaultTargets("/home/tester")
	byID := map[string]AgentTarget{}
	for _, tgt := range targets {
		byID[tgt.ID] = tgt
	}
	expected := map[string]string{
		"claude":   formatJSONServers,
		"codex":    formatTOMLServers,
		"opencode": formatJSONMCP,
		"cmdc":     formatJSONCMDC,
		"gemini":   formatJSONServers,
		"agy":      formatJSONServers,
		"qwen":     formatJSONServers,
		"dsh":      formatDSHCordis,
	}
	for id, format := range expected {
		got, ok := byID[id]
		if !ok {
			t.Fatalf("missing default target for %s", id)
		}
		if got.Format != format {
			t.Fatalf("%s format = %q, want %q", id, got.Format, format)
		}
	}
	if !strings.HasSuffix(byID["claude"].ConfigPath, filepath.Join(".claude.json")) {
		t.Fatalf("claude path wrong: %s", byID["claude"].ConfigPath)
	}
	if !strings.HasSuffix(byID["cmdc"].ConfigPath, filepath.Join(".commandcode", "mcp.json")) {
		t.Fatalf("cmdc path wrong: %s", byID["cmdc"].ConfigPath)
	}
	if !strings.HasSuffix(byID["dsh"].ConfigPath, filepath.Join("profiles", "web", "cordis.patch.yml")) {
		t.Fatalf("dsh path wrong: %s", byID["dsh"].ConfigPath)
	}
}

func TestSyncCMDCEntryShape(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "mcp.json")
	if err := os.WriteFile(path, []byte("{\n  \"mcpServers\": {}\n}\n"), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := st.SaveServer(Server{
		ID: "lwt-browser-playwright", Transport: transportStdio, Command: "npx",
		Args: []string{"-y", "@playwright/mcp@latest", "--cdp-endpoint", "http://127.0.0.1:18093"},
		Env:  map[string]string{"API_TOKEN": "cmdc-secret", "MODE": "dev"},
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["lwt-browser-playwright"] = []string{"cmdc"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	targets := []AgentTarget{{ID: "cmdc", ConfigPath: path, Format: formatJSONCMDC}}
	results, err := st.Sync(targets, map[string]bool{"cmdc": true}, false)
	if err != nil || results[0].Status != "synced" {
		t.Fatalf("Sync: %v %+v", err, results)
	}
	doc := readJSONMap(t, path)
	section, _ := doc["mcpServers"].(map[string]any)
	entry, ok := section["lwt-browser-playwright"].(map[string]any)
	if !ok {
		t.Fatalf("entry missing: %+v", section)
	}
	if entry["transport"] != "stdio" || entry["enabled"] != true {
		t.Fatalf("cmdc entry must carry transport+enabled: %+v", entry)
	}
	if entry["command"] != "npx" {
		t.Fatalf("command wrong: %v", entry["command"])
	}
	env, _ := entry["env"].(map[string]any)
	if env["API_TOKEN"] != "cmdc-secret" || env["MODE"] != "dev" {
		t.Fatalf("env wrong: %+v", env)
	}

	// Unbind: managed entry removed, section stays a valid object.
	cat, _ = st.LoadWithSecrets()
	cat.Bindings["lwt-browser-playwright"] = []string{}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	if _, err := st.Sync(targets, map[string]bool{"cmdc": true}, false); err != nil {
		t.Fatalf("second Sync: %v", err)
	}
	doc = readJSONMap(t, path)
	section, _ = doc["mcpServers"].(map[string]any)
	if _, ok := section["lwt-browser-playwright"]; ok {
		t.Fatalf("entry not removed: %+v", section)
	}
}

func TestSyncDSHCordisPatchYAML(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "cordis.patch.yml")
	seed := `# user patch layer
- id: ui-settings-general
  name: "@deepseek-ai/dsh-client-ui-settings-general"
  config:
    welcomeNoticeVersion: 2026-08-13.1
`
	if err := os.WriteFile(path, []byte(seed), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := st.SaveServer(Server{
		ID: "lwt-browser-playwright", Transport: transportStdio, Command: "npx",
		Args: []string{"-y", "@playwright/mcp@latest", "--cdp-endpoint", "http://127.0.0.1:18093"},
		Env:  map[string]string{"API_TOKEN": "dsh-secret"},
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	if _, err := st.SaveServer(Server{
		ID: "remote-http", Transport: transportHTTP, URL: "https://example.com/mcp",
		Headers: map[string]string{"Authorization": "Bearer abc"},
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["lwt-browser-playwright"] = []string{"dsh"}
	cat.Bindings["remote-http"] = []string{"dsh"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	targets := []AgentTarget{{ID: "dsh", ConfigPath: path, Format: formatDSHCordis}}
	if _, err := st.Sync(targets, map[string]bool{"dsh": true}, false); err != nil {
		t.Fatalf("Sync: %v", err)
	}
	raw, _ := os.ReadFile(path)
	text := string(raw)
	for _, needle := range []string{
		`- id: ui-settings-general`,
		blockBegin, blockEnd,
		`- insert:`,
		`- id: lwt-mcp-lwt-browser-playwright`,
		`name: '@deepseek-ai/dsh-mcp-client'`,
		`serverName: lwt-browser-playwright`,
		`transport: stdio`,
		`command: "npx"`,
		`- "-y"`,
		`cwd: !!js process.cwd()`,
		`serverName: remote-http`,
		`transport: streamable-http`,
		`url: "https://example.com/mcp"`,
		`API_TOKEN: "dsh-secret"`,
	} {
		if !strings.Contains(text, needle) {
			t.Fatalf("expected %q in synced YAML:\n%s", needle, text)
		}
	}
	// A second sync must not duplicate the managed block.
	if _, err := st.Sync(targets, map[string]bool{"dsh": true}, false); err != nil {
		t.Fatalf("resync: %v", err)
	}
	raw, _ = os.ReadFile(path)
	if strings.Count(string(raw), blockBegin) != 1 {
		t.Fatalf("managed block duplicated:\n%s", string(raw))
	}

	// Unbind both: block disappears, user YAML survives.
	cat, _ = st.LoadWithSecrets()
	cat.Bindings["lwt-browser-playwright"] = []string{}
	cat.Bindings["remote-http"] = []string{}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	if _, err := st.Sync(targets, map[string]bool{"dsh": true}, false); err != nil {
		t.Fatalf("remove sync: %v", err)
	}
	raw, _ = os.ReadFile(path)
	text = string(raw)
	if strings.Contains(text, blockBegin) || strings.Contains(text, "dsh-mcp-client") {
		t.Fatalf("managed block not removed:\n%s", text)
	}
	if !strings.Contains(text, "ui-settings-general") {
		t.Fatalf("user YAML lost:\n%s", text)
	}
}

func TestSyncDSHStripsEmptyFlowArray(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "cordis.patch.yml")
	seed := "# comment header\n[]\n"
	if err := os.WriteFile(path, []byte(seed), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := st.SaveServer(Server{ID: "srv-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "a"}}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["srv-a"] = []string{"dsh"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	targets := []AgentTarget{{ID: "dsh", ConfigPath: path, Format: formatDSHCordis}}
	if _, err := st.Sync(targets, map[string]bool{"dsh": true}, false); err != nil {
		t.Fatalf("Sync: %v", err)
	}
	raw, _ := os.ReadFile(path)
	text := string(raw)
	if strings.Contains(text, "[]") {
		t.Fatalf("empty flow array must be stripped before appending block:\n%s", text)
	}
	if !strings.Contains(text, "# comment header") || !strings.Contains(text, "- insert:") {
		t.Fatalf("unexpected YAML:\n%s", text)
	}
}

func TestSyncSkipsUninstalledUnlessForced(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	geminiPath := filepath.Join(dir, "settings.json")
	if _, err := st.SaveServer(Server{ID: "g-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "g-mcp"}}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["g-a"] = []string{"gemini"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}
	targets := []AgentTarget{{ID: "gemini", ConfigPath: geminiPath, Format: formatJSONServers}}

	results, err := st.Sync(targets, map[string]bool{"gemini": false}, false)
	if err != nil {
		t.Fatalf("Sync: %v", err)
	}
	if results[0].Status != "skipped" {
		t.Fatalf("expected skipped, got %+v", results[0])
	}
	if _, err := os.Stat(geminiPath); !os.IsNotExist(err) {
		t.Fatalf("uninstalled agent config should not be written")
	}

	results, err = st.Sync(targets, map[string]bool{"gemini": false}, true)
	if err != nil {
		t.Fatalf("forced Sync: %v", err)
	}
	if results[0].Status != "synced" {
		t.Fatalf("expected synced with forceAll, got %+v", results[0])
	}
	if _, err := os.Stat(geminiPath); err != nil {
		t.Fatalf("forced sync did not write config: %v", err)
	}
}

func TestDeleteServerRemovesBindingsAndSecrets(t *testing.T) {
	st := newTestStore(t)
	if _, err := st.SaveServer(Server{
		ID: "gone-srv", Transport: transportHTTP, URL: "https://example.com/gone",
		Headers: map[string]string{"Authorization": "Bearer gone-secret"},
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["gone-srv"] = []string{"claude", "codex"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}

	found, err := st.DeleteServer("gone-srv")
	if err != nil {
		t.Fatalf("DeleteServer: %v", err)
	}
	if !found {
		t.Fatalf("expected server to be found")
	}
	pub, err := st.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	for _, srv := range pub.Servers {
		if srv.ID == "gone-srv" {
			t.Fatalf("server still present after delete")
		}
	}
	if _, ok := pub.Bindings["gone-srv"]; ok {
		t.Fatalf("binding still present after delete")
	}
	secRaw, _ := os.ReadFile(filepath.Join(st.dir, secretsFile))
	if strings.Contains(string(secRaw), "gone-secret") {
		t.Fatalf("secret not removed on delete")
	}
}

func TestSyncCodexRepairsOrphanEndMarker(t *testing.T) {
	seed := `model = "gpt-5"
web_search = "live"

[model_providers.gateway]
name = "Gateway"

[mcp_servers.infiniweb]
url = "https://example.com/mcp"

[mcp_servers.infiniweb.headers]
Authorization = "Bearer placeholder"

[mcp_servers.lwt-browser-playwright]
command = "npx"
args = ["-y", "@playwright/mcp@latest"]

# END LWT_AGENTS_HUB_MCP
`
	desired := map[string]Server{
		"codex-a": {ID: "codex-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "codex-a-mcp"}},
	}
	out, _, _, err := renderTOMLServers([]byte(seed), desired, nil, false)
	if err != nil {
		t.Fatalf("renderTOMLServers: %v", err)
	}
	text := string(out)
	for _, gone := range []string{"mcp_servers.infiniweb", "mcp_servers.lwt-browser-playwright"} {
		if strings.Contains(text, gone) {
			t.Fatalf("orphan managed table %q not cleaned:\n%s", gone, text)
		}
	}
	if strings.Count(text, blockEnd) != 1 || !strings.Contains(text, blockBegin) {
		t.Fatalf("expected exactly one managed block, got:\n%s", text)
	}
	for _, keep := range []string{`model = "gpt-5"`, `web_search = "live"`, "[model_providers.gateway]", "[mcp_servers.codex-a]"} {
		if !strings.Contains(text, keep) {
			t.Fatalf("expected %q to be preserved:\n%s", keep, text)
		}
	}
	if err := validateTOMLDuplicateKeys(text); err != nil {
		t.Fatalf("repaired TOML still has duplicate keys: %v\n%s", err, text)
	}
}

func TestSyncCodexDeduplicatesTablesOutsideManagedBlock(t *testing.T) {
	seed := `model = "gpt-5"

[model_providers.gateway]
name = "Gateway"

[mcp_servers.codex-a]
command = "old"

[mcp_servers.codex-a.env]
API_TOKEN = "old-token"

[mcp_servers.manual-other]
command = "python"
`
	desired := map[string]Server{
		"codex-a": {
			ID: "codex-a", Transport: transportStdio, Command: "npx",
			Args: []string{"-y", "codex-a-mcp"}, Env: map[string]string{"API_TOKEN": "new-token"},
		},
	}
	out, _, _, err := renderTOMLServers([]byte(seed), desired, nil, false)
	if err != nil {
		t.Fatalf("renderTOMLServers: %v", err)
	}
	text := string(out)
	if strings.Count(text, "[mcp_servers.codex-a]") != 1 {
		t.Fatalf("duplicate [mcp_servers.codex-a] table remains:\n%s", text)
	}
	if strings.Count(text, "[mcp_servers.codex-a.env]") != 1 {
		t.Fatalf("duplicate codex-a env table remains:\n%s", text)
	}
	if strings.Contains(text, `command = "old"`) {
		t.Fatalf("stale outside table content was not removed:\n%s", text)
	}
	if !strings.Contains(text, "[mcp_servers.manual-other]") || !strings.Contains(text, "[model_providers.gateway]") {
		t.Fatalf("unrelated tables were removed:\n%s", text)
	}
	if err := validateTOMLDuplicateKeys(text); err != nil {
		t.Fatalf("deduped TOML rejected by validator: %v\n%s", err, text)
	}
}

func TestSyncCodexManagedBlockIdempotent(t *testing.T) {
	dir := t.TempDir()
	codexPath := filepath.Join(dir, "config.toml")
	seed := "model = \"gpt-5\"\n"
	desired := map[string]Server{
		"codex-a": {ID: "codex-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "codex-a-mcp"}},
	}
	first, _, _, err := renderTOMLServers([]byte(seed), desired, nil, false)
	if err != nil {
		t.Fatalf("first render: %v", err)
	}
	second, _, _, err := renderTOMLServers(first, desired, nil, false)
	if err != nil {
		t.Fatalf("second render: %v", err)
	}
	if string(first) != string(second) {
		t.Fatalf("managed block update is not idempotent:\n--- first ---\n%s\n--- second ---\n%s", first, second)
	}
	if strings.Count(string(second), blockBegin) != 1 || strings.Count(string(second), blockEnd) != 1 ||
		strings.Count(string(second), "[mcp_servers.codex-a]") != 1 {
		t.Fatalf("managed block duplicated on resync:\n%s", second)
	}
	_ = codexPath
}

func TestRenderTOMLServersRejectsDuplicateKeys(t *testing.T) {
	if err := validateTOMLDuplicateKeys("[mcp_servers.a]\ncommand = \"x\"\ncommand = \"y\"\n"); err == nil {
		t.Fatalf("validator accepted duplicate key inside a table")
	}
	if err := validateTOMLDuplicateKeys("[mcp_servers.a]\ncommand = \"x\"\n[mcp_servers.a]\ncommand = \"y\"\n"); err == nil {
		t.Fatalf("validator accepted duplicate table header")
	}
	seed := "model = \"a\"\nmodel = \"b\"\n"
	desired := map[string]Server{
		"codex-a": {ID: "codex-a", Transport: transportStdio, Command: "npx"},
	}
	out, _, _, err := renderTOMLServers([]byte(seed), desired, nil, false)
	if err == nil || !strings.Contains(err.Error(), "duplicate keys") {
		t.Fatalf("expected duplicate-key refusal, got out=%q err=%v", string(out), err)
	}
}

// Sync mirrors the rendered config into every ExtraPath so all launch contexts
// (standard HOME, CLAUDE_CONFIG_DIR, CODEX_HOME) read the same servers.
func TestSyncRejectsPluginFormatTarget(t *testing.T) {
	st := newTestStore(t)
	if _, err := st.SaveServer(Server{
		ID: "srv-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "a-mcp"},
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, err := st.LoadWithSecrets()
	if err != nil {
		t.Fatal(err)
	}
	cat.Bindings["srv-a"] = []string{"ui-assistant"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatal(err)
	}
	targets := []AgentTarget{{
		ID: "ui-assistant", ConfigPath: "plugin:ui-assistant", Format: "plugin:ui-assistant",
	}}
	results, err := st.Sync(targets, map[string]bool{"ui-assistant": true}, true)
	if err != nil {
		t.Fatalf("Sync: %v", err)
	}
	if len(results) != 1 || results[0].Status != "error" ||
		!strings.Contains(results[0].Error, "plugin target requires HTTP sync adapter") {
		t.Fatalf("unexpected plugin sync result: %+v", results)
	}
	ledger, err := st.LoadManaged()
	if err != nil {
		t.Fatal(err)
	}
	if ids, ok := ledger["ui-assistant"]; ok && len(ids) > 0 {
		t.Fatalf("plugin target wrote managed ledger: %v", ids)
	}
	if _, _, _, err := st.Preview("ui-assistant", targets, true); err == nil ||
		!strings.Contains(err.Error(), "plugin target requires HTTP sync adapter") {
		t.Fatalf("plugin Preview err = %v", err)
	}
}

func TestSyncMirrorsExtraPaths(t *testing.T) {
	st := newTestStore(t)
	dir := t.TempDir()
	primary := filepath.Join(dir, "home", ".claude.json")
	extraConfig := filepath.Join(dir, "cloudcli", "home", ".claude", ".claude.json")
	extraHome := filepath.Join(dir, "cloudcli", "home", ".claude.json")

	if _, err := st.SaveServer(Server{ID: "srv-a", Transport: transportStdio, Command: "npx", Args: []string{"-y", "a-mcp"}}); err != nil {
		t.Fatalf("save: %v", err)
	}
	cat, _ := st.LoadWithSecrets()
	cat.Bindings["srv-a"] = []string{"claude"}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("save catalog: %v", err)
	}

	targets := []AgentTarget{{
		ID:         "claude",
		ConfigPath: primary,
		Format:     formatJSONServers,
		ExtraPaths: []string{extraConfig, extraHome},
	}}
	results, err := st.Sync(targets, map[string]bool{"claude": true}, false)
	if err != nil || results[0].Status != "synced" {
		t.Fatalf("Sync: %v %+v", err, results)
	}
	for _, path := range []string{primary, extraConfig, extraHome} {
		doc := readJSONMap(t, path)
		section, _ := doc["mcpServers"].(map[string]any)
		if _, ok := section["srv-a"]; !ok {
			t.Fatalf("mirrored path %s missing srv-a: %+v", path, section)
		}
	}
}

func TestDefaultTargetsAgyMirrorsPaseoAndOrca(t *testing.T) {
	home := t.TempDir()
	volumesRoot := t.TempDir()
	t.Setenv("LWT_VOLUME_PASEO", "")
	t.Setenv("LWT_VOLUME_ORCA", "")
	t.Setenv("LWT_VOLUMES_ROOT", volumesRoot)
	for _, slug := range []string{"paseo", "orca"} {
		if err := os.MkdirAll(filepath.Join(volumesRoot, slug, "home"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	targets := DefaultTargets(home)
	var agyTarget *AgentTarget
	for i := range targets {
		if targets[i].ID == "agy" {
			agyTarget = &targets[i]
			break
		}
	}
	if agyTarget == nil {
		t.Fatalf("missing agy target")
	}
	all := append([]string{agyTarget.ConfigPath}, agyTarget.ExtraPaths...)
	joined := strings.Join(all, "\n")
	for _, want := range []string{
		filepath.Join(volumesRoot, "paseo", "home", ".gemini", "config", "mcp_config.json"),
		filepath.Join(volumesRoot, "orca", "home", ".gemini", "config", "mcp_config.json"),
		filepath.Join(home, ".gemini", "config", "mcp_config.json"),
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("agy targets missing %s; got:\n%s", want, joined)
		}
	}
}
