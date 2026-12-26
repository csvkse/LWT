package mcp

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDefaultTargetsIncludeAitool(t *testing.T) {
	home := t.TempDir()
	t.Setenv("AITOOL_PERSONAL_HOME", "")

	targets := DefaultTargets(home)
	var found *AgentTarget
	for i := range targets {
		if targets[i].ID == "aitool" {
			found = &targets[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("expected aitool target in DefaultTargets")
	}
	wantPath := filepath.Join(home, ".aitool", "mcp.json")
	if found.ConfigPath != wantPath {
		t.Fatalf("ConfigPath = %q, want %q", found.ConfigPath, wantPath)
	}
	if found.Format != formatJSONServers {
		t.Fatalf("Format = %q, want %q", found.Format, formatJSONServers)
	}

	custom := filepath.Join(home, "custom-aitool")
	t.Setenv("AITOOL_PERSONAL_HOME", custom)
	targets = DefaultTargets(home)
	for i := range targets {
		if targets[i].ID == "aitool" {
			if targets[i].ConfigPath != filepath.Join(custom, "mcp.json") {
				t.Fatalf("custom ConfigPath = %q, want %q", targets[i].ConfigPath, filepath.Join(custom, "mcp.json"))
			}
		}
	}
}

func TestSyncAitoolMcpJsonPreservesUserEntries(t *testing.T) {
	dir := t.TempDir()
	store, err := OpenStore(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	aitoolHome := filepath.Join(dir, ".aitool")
	if err := os.MkdirAll(aitoolHome, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	cfgPath := filepath.Join(aitoolHome, "mcp.json")
	if err := os.WriteFile(cfgPath, []byte(`{"mcpServers":{"manual":{"command":"echo","args":["hi"]}}}`), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	if _, err := store.SaveServer(Server{
		ID:        "demo-mcp",
		Name:      "Demo MCP",
		Transport: transportStdio,
		Command:   "npx",
		Args:      []string{"-y", "@example/mcp"},
	}); err != nil {
		t.Fatalf("SaveServer: %v", err)
	}
	cat, err := store.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	cat.Bindings = map[string][]string{"demo-mcp": {"aitool"}}
	if err := store.SaveCatalog(cat); err != nil {
		t.Fatalf("SaveCatalog: %v", err)
	}

	target := AgentTarget{ID: "aitool", Name: "AITool", ConfigPath: cfgPath, Format: formatJSONServers}
	if _, err := store.Sync([]AgentTarget{target}, map[string]bool{"aitool": true}, false); err != nil {
		t.Fatalf("Sync: %v", err)
	}
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	content := string(raw)
	if !containsAll(content, `"manual"`, `"demo-mcp"`, `"npx"`) {
		t.Fatalf("expected both manual and managed servers in mcp.json, got: %s", content)
	}
}

func containsAll(s string, subs ...string) bool {
	for _, sub := range subs {
		if !stringContains(s, sub) {
			return false
		}
	}
	return true
}

func stringContains(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexString(s, sub) >= 0)
}

func indexString(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
