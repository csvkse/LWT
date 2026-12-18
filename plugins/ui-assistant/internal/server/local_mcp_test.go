package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/ui-assistant/internal/mcpclient"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/provider"
	"linuxwebtool.local/ui-assistant/internal/store"
)

type fakeLocalCall struct {
	ServerID string
	ToolName string
	Args     map[string]any
}

type fakeLocalMCP struct {
	mu     sync.Mutex
	tools  []mcpclient.LocalTool
	calls  []fakeLocalCall
	result mcpclient.Result
	err    error
}

func (f *fakeLocalMCP) LocalTools() []mcpclient.LocalTool {
	return append([]mcpclient.LocalTool(nil), f.tools...)
}

func (f *fakeLocalMCP) CallTool(_ context.Context, serverID, toolName string, args map[string]any) (mcpclient.Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := make(map[string]any, len(args))
	for k, v := range args {
		cp[k] = v
	}
	f.calls = append(f.calls, fakeLocalCall{ServerID: serverID, ToolName: toolName, Args: cp})
	if f.err != nil {
		return mcpclient.Result{}, f.err
	}
	return f.result, nil
}

func (f *fakeLocalMCP) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *fakeLocalMCP) callsCopy() []fakeLocalCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fakeLocalCall(nil), f.calls...)
}

func requestToolNames(req provider.ChatRequest) map[string]int {
	out := map[string]int{}
	for _, tool := range req.Tools {
		fn, _ := tool["function"].(map[string]any)
		if name, _ := fn["name"].(string); name != "" {
			out[name]++
		}
	}
	return out
}

func localTestTools() []mcpclient.LocalTool {
	return []mcpclient.LocalTool{
		{
			Name: "srv__list_items", WireName: "mcp__srv__list_items", ServerID: "srv", ToolName: "list_items",
			Title: "List Items", Description: "list items",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{"limit": map[string]any{"type": "integer"}}},
		},
		{
			Name: "srv__delete_item", WireName: "mcp__srv__delete_item", ServerID: "srv", ToolName: "delete_item",
			Title: "Delete Item", Description: "delete item",
		},
		{
			Name: "srv__read_secrets", WireName: "mcp__srv__read_secrets", ServerID: "srv", ToolName: "read_secrets",
			Title: "Read Secret", Description: "read secret",
		},
	}
}

func TestLocalMCPToolDiscoveryAndDisabledGroup(t *testing.T) {
	fake := &fakeLocalMCP{tools: localTestTools()}
	prov := &mockProvider{script: func(_ provider.ChatRequest, _ int) (provider.ChatResponse, []string, error) {
		return finalReply("done"), nil, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true, localMCP: fake})
	id := env.createSession("tab-1", policy.ModeReadOnly, "local-list")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)

	// A browser-discovered tool colliding with a local tool must not create a duplicate.
	resp, data := env.do(http.MethodPost, "/api/mcp/discover", map[string]any{
		"sessionId": id, "clientId": "tab-1",
		"tools": []map[string]any{{"name": "srv__list_items", "description": "browser duplicate"}, {"name": "browser_only", "description": "browser only"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("discover status=%d body=%s", resp.StatusCode, data)
	}

	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "what tools?"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("message status=%d body=%s", resp.StatusCode, data)
	}
	sse.waitEvent(t, "turn_completed", 5*time.Second)

	reqs := prov.Requests()
	if len(reqs) != 1 {
		t.Fatalf("provider requests = %d want 1", len(reqs))
	}
	names := requestToolNames(reqs[0])
	if names["mcp__srv__list_items"] != 1 {
		t.Fatalf("local tool count = %d want 1 (local wins over browser duplicate)", names["mcp__srv__list_items"])
	}
	if names["mcp__srv__delete_item"] != 1 || names["mcp__browser_only"] != 1 {
		t.Fatalf("missing expected tools: %v", names)
	}
	if names["mcp__srv__read_secrets"] != 0 {
		t.Fatalf("R4 local tool exposed to model: %v", names)
	}

	disabled := []string{"mcp"}
	if _, err := env.store.Update(store.ConfigUpdate{DisabledToolGroups: &disabled}); err != nil {
		t.Fatalf("disable mcp group: %v", err)
	}
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "again"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("second message status=%d body=%s", resp.StatusCode, data)
	}
	sse.waitEvent(t, "turn_completed", 5*time.Second)
	reqs = prov.Requests()
	if len(reqs) < 2 {
		t.Fatalf("expected second provider request")
	}
	for name := range requestToolNames(reqs[1]) {
		if strings.HasPrefix(name, "mcp") {
			t.Fatalf("mcp group disabled but tool exposed: %s", name)
		}
	}
}

func TestLocalMCPExecutionR0UntrustedAndNoToolRequest(t *testing.T) {
	fake := &fakeLocalMCP{
		tools: localTestTools(),
		result: mcpclient.Result{
			Content: []map[string]any{{"type": "text", "text": "items:1,2"}},
			Raw:     json.RawMessage(`{"content":[{"type":"text","text":"items:1,2"}]}`),
		},
	}
	prov := &mockProvider{script: func(_ provider.ChatRequest, call int) (provider.ChatResponse, []string, error) {
		if call == 0 {
			return toolReply("call_local_r0", "mcp__srv__list_items", `{"limit":2}`), nil, nil
		}
		return finalReply("done"), nil, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true, localMCP: fake})
	id := env.createSession("tab-1", policy.ModeReadOnly, "local-r0")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)

	resp, data := env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "list"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("message status=%d body=%s", resp.StatusCode, data)
	}
	var gotResult bool
	for {
		ev, ok := sse.next(5 * time.Second)
		if !ok {
			t.Fatalf("timed out waiting for turn_completed")
		}
		if ev.Type == "approval_request" || ev.Type == "tool_request" {
			t.Fatalf("local R0 must not emit %s: %v", ev.Type, ev.Data)
		}
		if ev.Type == "tool_result" {
			if ev.Data["ok"] != true {
				t.Fatalf("tool_result not ok: %v", ev.Data)
			}
			gotResult = true
		}
		if ev.Type == "turn_completed" {
			break
		}
	}
	if !gotResult {
		t.Fatal("missing local tool_result")
	}
	calls := fake.callsCopy()
	if len(calls) != 1 || calls[0].ServerID != "srv" || calls[0].ToolName != "list_items" {
		t.Fatalf("unexpected local calls: %+v", calls)
	}
	if limit, _ := calls[0].Args["limit"].(float64); limit != 2 {
		t.Fatalf("args not forwarded: %+v", calls[0].Args)
	}
	reqs := prov.Requests()
	if len(reqs) < 2 {
		t.Fatalf("expected second provider request")
	}
	foundUntrusted := false
	for _, m := range reqs[1].Messages {
		if m.Role == "tool" && strings.Contains(m.Content, `"untrusted":true`) && strings.Contains(m.Content, `"ok":true`) && strings.Contains(m.Content, "items:1,2") {
			foundUntrusted = true
		}
	}
	if !foundUntrusted {
		t.Fatalf("tool result message missing untrusted payload")
	}
	entries := env.auditEntries(id)
	foundAudit := false
	for _, e := range entries {
		if e.Tool == "mcp.call_tool" && e.Risk == "R0" && e.Result == "ok" {
			foundAudit = true
			if !strings.Contains(e.ArgsSummary, "srv__list_items") {
				t.Fatalf("audit args summary missing server tool identity: %q", e.ArgsSummary)
			}
		}
	}
	if !foundAudit {
		t.Fatalf("missing local mcp audit entry: %+v", entries)
	}
}

func TestLocalMCPExecutionR3ApprovalGate(t *testing.T) {
	fake := &fakeLocalMCP{
		tools: localTestTools(),
		result: mcpclient.Result{
			Content: []map[string]any{{"type": "text", "text": "deleted:42"}},
			Raw:     json.RawMessage(`{"content":[{"type":"text","text":"deleted:42"}]}`),
		},
	}
	prov := &mockProvider{script: func(_ provider.ChatRequest, call int) (provider.ChatResponse, []string, error) {
		if call == 0 {
			return toolReply("call_local_r3", "mcp__srv__delete_item", `{"id":"42"}`), nil, nil
		}
		return finalReply("done"), nil, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true, localMCP: fake})
	allowR3 := true
	if _, err := env.store.Update(store.ConfigUpdate{AllowR3: &allowR3}); err != nil {
		t.Fatalf("enable allowR3: %v", err)
	}
	id := env.createSession("tab-1", policy.ModeReadWrite, "local-r3")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)
	resp, data := env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "delete"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("message status=%d body=%s", resp.StatusCode, data)
	}
	ap := sse.waitEvent(t, "approval_request", 5*time.Second)
	if strOf(ap.Data, "risk") != "R3" || ap.Data["strongConfirm"] != true {
		t.Fatalf("unexpected approval request: %v", ap.Data)
	}
	if fake.callCount() != 0 {
		t.Fatalf("tool executed before approval")
	}
	approvalID := strOf(ap.Data, "approvalId")
	callID := strOf(ap.Data, "callId")
	argsHash := strOf(ap.Data, "argsHash")
	resp, data = env.do(http.MethodPost, "/api/sessions/"+id+"/approvals/"+approvalID, map[string]any{
		"clientId": "tab-1", "callId": callID, "argsHash": argsHash, "approved": true, "strongConfirm": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("approve status=%d body=%s", resp.StatusCode, data)
	}
	var gotResult bool
	for {
		ev, ok := sse.next(5 * time.Second)
		if !ok {
			t.Fatalf("timed out waiting for turn_completed")
		}
		if ev.Type == "tool_request" {
			t.Fatalf("local MCP tool must not emit browser tool_request: %v", ev.Data)
		}
		if ev.Type == "tool_result" {
			if ev.Data["ok"] != true {
				t.Fatalf("tool_result not ok: %v", ev.Data)
			}
			gotResult = true
		}
		if ev.Type == "turn_completed" {
			break
		}
	}
	if !gotResult {
		t.Fatal("missing local tool_result after approval")
	}
	if fake.callCount() != 1 {
		t.Fatalf("local tool call count = %d want 1", fake.callCount())
	}
	reqs := prov.Requests()
	if len(reqs) < 2 {
		t.Fatalf("expected second provider request")
	}
	if !strings.Contains(reqs[1].Messages[len(reqs[1].Messages)-1].Content, `"untrusted":true`) {
		t.Fatalf("missing untrusted marker in tool result")
	}
	entries := env.auditEntries(id)
	foundAudit := false
	for _, e := range entries {
		if e.Tool == "mcp.call_tool" && e.Risk == "R3" && e.Result == "ok" && e.ApprovalResult == "approved" {
			foundAudit = true
			if !strings.Contains(e.ArgsSummary, "srv__delete_item") {
				t.Fatalf("audit summary missing server tool identity: %q", e.ArgsSummary)
			}
		}
	}
	if !foundAudit {
		t.Fatalf("missing approved R3 audit entry: %+v", entries)
	}
}

func TestLocalMCPExecutionDeniedWhenAllowR3False(t *testing.T) {
	fake := &fakeLocalMCP{
		tools: localTestTools(),
		result: mcpclient.Result{
			Raw: json.RawMessage(`{"content":[{"type":"text","text":"deleted"}]}`),
		},
	}
	prov := &mockProvider{script: func(_ provider.ChatRequest, call int) (provider.ChatResponse, []string, error) {
		if call == 0 {
			return toolReply("call_local_deny", "mcp__srv__delete_item", `{"id":"7"}`), nil, nil
		}
		return finalReply("done"), nil, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true, localMCP: fake})
	id := env.createSession("tab-1", policy.ModeReadWrite, "local-allowR3-off")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)
	resp, data := env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "delete"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("message status=%d body=%s", resp.StatusCode, data)
	}
	var denied bool
	for {
		ev, ok := sse.next(5 * time.Second)
		if !ok {
			t.Fatalf("timed out waiting for turn_completed")
		}
		if ev.Type == "approval_request" {
			t.Fatalf("allowR3=false must not emit approval_request: %v", ev.Data)
		}
		if ev.Type == "tool_result" {
			errObj, _ := ev.Data["error"].(map[string]any)
			if ev.Data["ok"] == false && strOf(errObj, "code") == policy.CodePolicyDenied {
				denied = true
			}
		}
		if ev.Type == "turn_completed" {
			break
		}
	}
	if !denied {
		t.Fatal("expected POLICY_DENIED tool_result for R3 local tool")
	}
	if fake.callCount() != 0 {
		t.Fatalf("R3 local tool executed with allowR3=false")
	}
}

func TestLocalMCPExecutionDeniedWhenGroupDisabled(t *testing.T) {
	fake := &fakeLocalMCP{
		tools:  localTestTools(),
		result: mcpclient.Result{Raw: json.RawMessage(`{"content":[]}`)},
	}
	prov := &mockProvider{script: func(_ provider.ChatRequest, call int) (provider.ChatResponse, []string, error) {
		if call == 0 {
			return toolReply("call_local_disabled", "mcp__srv__list_items", `{}`), nil, nil
		}
		return finalReply("done"), nil, nil
	}}
	env := newTestEnv(t, envOptions{provider: prov, setKey: true, localMCP: fake})
	disabled := []string{"mcp"}
	if _, err := env.store.Update(store.ConfigUpdate{DisabledToolGroups: &disabled}); err != nil {
		t.Fatalf("disable mcp: %v", err)
	}
	id := env.createSession("tab-1", policy.ModeReadWrite, "local-disabled")
	sse, _ := env.openSSE(id, "tab-1")
	sse.waitEvent(t, "hello", 2*time.Second)
	resp, data := env.do(http.MethodPost, "/api/sessions/"+id+"/messages", map[string]any{"clientId": "tab-1", "text": "list"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("message status=%d body=%s", resp.StatusCode, data)
	}
	var denied bool
	for {
		ev, ok := sse.next(5 * time.Second)
		if !ok {
			t.Fatalf("timed out waiting for turn_completed")
		}
		if ev.Type == "tool_result" {
			errObj, _ := ev.Data["error"].(map[string]any)
			if ev.Data["ok"] == false && strOf(errObj, "code") == policy.CodePolicyDenied {
				denied = true
			}
		}
		if ev.Type == "turn_completed" {
			break
		}
	}
	if !denied || fake.callCount() != 0 {
		t.Fatalf("disabled mcp group must deny local tool: denied=%v calls=%d", denied, fake.callCount())
	}
}
