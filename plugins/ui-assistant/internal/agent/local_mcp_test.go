package agent

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"linuxwebtool.local/ui-assistant/internal/mcpclient"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/session"
	"linuxwebtool.local/ui-assistant/internal/store"
)

type fakeLocalMCP struct {
	tools []mcpclient.LocalTool
}

func (f *fakeLocalMCP) LocalTools() []mcpclient.LocalTool { return f.tools }

func (f *fakeLocalMCP) CallTool(ctx context.Context, serverID, toolName string, args map[string]any) (mcpclient.Result, error) {
	return mcpclient.Result{}, nil
}

func toolNamesFromDefs(defs []map[string]any) map[string]int {
	out := map[string]int{}
	for _, d := range defs {
		fn, _ := d["function"].(map[string]any)
		name, _ := fn["name"].(string)
		out[name]++
	}
	return out
}

func TestLocalMCPToolDefsFilterR4AndMergeWithBrowser(t *testing.T) {
	local := &fakeLocalMCP{tools: []mcpclient.LocalTool{
		{Name: "srv__list_items", WireName: "mcp__srv__list_items", ServerID: "srv", ToolName: "list_items", Title: "List", Description: "list items", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"limit": map[string]any{"type": "integer"}}}},
		{Name: "srv__delete_item", WireName: "mcp__srv__delete_item", ServerID: "srv", ToolName: "delete_item", Description: "delete item"},
		{Name: "srv__read_secrets", WireName: "mcp__srv__read_secrets", ServerID: "srv", ToolName: "read_secrets", Description: "read secret"},
		{Name: "srv__bad name", WireName: "mcp__srv__bad_name", ServerID: "srv", ToolName: "bad name"},
	}}
	engine := NewEngine(Options{LocalMCP: local})
	sessions := session.NewManager()
	sess, err := sessions.Create("tab-1", policy.ModeReadOnly, "local", "tester")
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	cfg := store.DefaultConfig()
	if _, skipped := engine.RegisterDynamicMCP(sess.ID, []policy.DynamicTool{
		{Name: "srv__list_items", Description: "browser duplicate"},
		{Name: "browser_only", Description: "browser tool"},
	}); skipped != 0 {
		t.Fatalf("unexpected skipped browser tools: %d", skipped)
	}
	defs := engine.toolDefs(cfg, sess)
	names := toolNamesFromDefs(defs)
	if names["mcp__srv__list_items"] != 1 {
		t.Fatalf("local tool count = %d want 1 (local must win over browser duplicate)", names["mcp__srv__list_items"])
	}
	if names["mcp__srv__delete_item"] != 1 || names["mcp__browser_only"] != 1 {
		t.Fatalf("missing expected dynamic tools: %v", names)
	}
	if names["mcp__srv__read_secrets"] != 0 {
		t.Fatalf("R4 local tool must never be exposed: %v", names)
	}
	if names["mcp__srv__bad_name"] != 0 {
		t.Fatalf("invalid local tool name must be skipped: %v", names)
	}
	var listDef map[string]any
	for _, d := range defs {
		fn, _ := d["function"].(map[string]any)
		if fn["name"] == "mcp__srv__list_items" {
			listDef = fn
		}
	}
	if listDef == nil {
		t.Fatalf("missing local list tool definition")
	}
	params, _ := listDef["parameters"].(map[string]any)
	if params["type"] != "object" || params["properties"] == nil {
		t.Fatalf("local tool schema not propagated: %+v", params)
	}
	if desc, _ := listDef["description"].(string); !strings.Contains(desc, "untrusted metadata") || !strings.Contains(desc, "R0") {
		t.Fatalf("unexpected description: %q", desc)
	}

	disabled := cfg
	disabled.DisabledToolGroups = []string{"mcp"}
	disabledNames := toolNamesFromDefs(engine.toolDefs(disabled, sess))
	for name := range disabledNames {
		if strings.HasPrefix(name, "mcp") {
			t.Fatalf("mcp group disabled but tool exposed: %s", name)
		}
	}

	if le, ok := engine.lookupLocalTool("mcp__srv__read_secrets"); !ok || le.risk != policy.RiskR4 {
		t.Fatalf("hidden R4 lookup = %+v ok=%v", le, ok)
	}
}

func TestLocalMCPToolDefsRespectSessionLimit(t *testing.T) {
	tools := make([]mcpclient.LocalTool, 0, 35)
	for i := 0; i < 35; i++ {
		name := fmt.Sprintf("tool%02d", i)
		wire := "mcp__srv__" + name
		tools = append(tools, mcpclient.LocalTool{Name: "srv__" + name, WireName: wire, ServerID: "srv", ToolName: name})
	}
	engine := NewEngine(Options{LocalMCP: &fakeLocalMCP{tools: tools}})
	sessions := session.NewManager()
	sess, err := sessions.Create("tab-1", policy.ModeReadOnly, "limit", "tester")
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	names := toolNamesFromDefs(engine.toolDefs(store.DefaultConfig(), sess))
	count := 0
	for name := range names {
		if strings.HasPrefix(name, "mcp__") {
			count++
		}
	}
	if count != maxDynamicMCPTools {
		t.Fatalf("dynamic tool count = %d want %d", count, maxDynamicMCPTools)
	}
}
