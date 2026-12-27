package agent

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/ui-assistant/internal/mcpclient"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/session"
	"linuxwebtool.local/ui-assistant/internal/store"
)

func TestDeliveryReceiptIdempotencyAndConflict(t *testing.T) {
	eng := NewEngine(Options{})
	sess, err := session.New("tab-1", policy.ModeReadOnly, "t2", "tester")
	if err != nil {
		t.Fatalf("new session: %v", err)
	}
	sub, err := sess.SubscribeController("tab-1", true)
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer sess.Unsubscribe(sub)

	run := eng.getOrCreateRun(sess.ID)
	run.mu.Lock()
	run.pending = make(map[string]*pendingTool)
	run.mu.Unlock()

	done := make(chan string, 1)
	go func() {
		_, st := eng.waitBrowser(context.Background(), sess, "tab-1", run, map[string]any{
			"callId": "c1", "name": "ui.get_route", "arguments": map[string]any{},
		}, 2*time.Second, policy.RiskR0, false)
		done <- st
	}()

	ev := <-sub.Events
	payload := ev.Payload
	deliveryID, _ := payload["deliveryId"].(string)
	if deliveryID == "" {
		t.Fatal("expected deliveryId in tool_request")
	}

	if got := eng.Receipt(sess, "tab-1", deliveryID, true); got != "RECEIVED" {
		t.Fatalf("receipt after ack = %q, want RECEIVED", got)
	}

	res := ToolResult{CallID: "c1", DeliveryID: deliveryID, OK: true, Data: json.RawMessage(`{"route":"/system"}`)}
	if err := eng.SubmitToolResult(sess, "tab-1", res); err != nil {
		t.Fatalf("first submit failed: %v", err)
	}
	if st := <-done; st != "" {
		t.Fatalf("waitBrowser status = %q, want empty", st)
	}
	if got := eng.Receipt(sess, "tab-1", deliveryID, false); got != "ACCEPTED" {
		t.Fatalf("receipt after accept = %q, want ACCEPTED", got)
	}
	// Duplicate identical submission is idempotent.
	if err := eng.SubmitToolResult(sess, "tab-1", res); err != nil {
		t.Fatalf("duplicate identical submit failed: %v", err)
	}
	// Conflicting payload for same deliveryId must be rejected.
	conflict := ToolResult{CallID: "c1", DeliveryID: deliveryID, OK: false, Error: &ToolError{Code: "ERR"}}
	if err := eng.SubmitToolResult(sess, "tab-1", conflict); err == nil {
		t.Fatal("expected error for conflicting receipt payload")
	}
}

func TestDeliveryConcurrentSubmitCancelTimeout(t *testing.T) {
	eng := NewEngine(Options{})
	sess, _ := session.New("tab-1", policy.ModeReadOnly, "t3", "tester")
	sub, _ := sess.SubscribeController("tab-1", true)
	defer sess.Unsubscribe(sub)

	run := eng.getOrCreateRun(sess.ID)
	run.mu.Lock()
	run.pending = make(map[string]*pendingTool)
	run.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = eng.waitBrowser(ctx, sess, "tab-1", run, map[string]any{
			"callId": "c-race", "name": "ui.get_route", "arguments": map[string]any{},
		}, 40*time.Millisecond, policy.RiskR0, false)
	}()

	ev := <-sub.Events
	payload := ev.Payload
	deliveryID, _ := payload["deliveryId"].(string)

	// Race submit, cancel, and takeover.
	var raceWG sync.WaitGroup
	raceWG.Add(3)
	go func() {
		defer raceWG.Done()
		_ = eng.SubmitToolResult(sess, "tab-1", ToolResult{CallID: "c-race", DeliveryID: deliveryID, OK: true})
	}()
	go func() {
		defer raceWG.Done()
		cancel()
	}()
	go func() {
		defer raceWG.Done()
		_ = sess.Takeover("tab-2")
	}()
	raceWG.Wait()
	wg.Wait()

	run.mu.Lock()
	left := len(run.pending)
	run.mu.Unlock()
	if left != 0 {
		t.Fatalf("pending leaked: %d", left)
	}
	// Old controller must not be able to submit after takeover.
	if err := eng.SubmitToolResult(sess, "tab-1", ToolResult{CallID: "c-race", DeliveryID: deliveryID, OK: true}); err == nil {
		t.Fatal("old controller must be rejected after takeover")
	}
}

func TestDeliveryCircuitBreakerLocalMCPAndProbe(t *testing.T) {
	local := &fakeLocalMCP{tools: []mcpclient.LocalTool{
		{Name: "srv__list_items", WireName: "mcp__srv__list_items", ServerID: "srv", ToolName: "list_items"},
	}}
	eng := NewEngine(Options{LocalMCP: local})
	sess, _ := session.New("tab-1", policy.ModeReadOnly, "t4", "tester")
	sub, _ := sess.SubscribeController("tab-1", true)
	defer sess.Unsubscribe(sub)

	run := eng.getOrCreateRun(sess.ID)
	run.mu.Lock()
	run.pending = make(map[string]*pendingTool)
	run.mu.Unlock()

	for i := 0; i < 2; i++ {
		_, st := eng.waitBrowser(context.Background(), sess, "tab-1", run, map[string]any{
			"callId": "t-" + string(rune('1'+i)), "name": "ui.get_route", "arguments": map[string]any{},
		}, 15*time.Millisecond, policy.RiskR0, false)
		if st != "timeout" {
			t.Fatalf("call %d status = %q, want timeout", i, st)
		}
		<-sub.Events
	}
	if !run.browserPaused() {
		t.Fatal("expected circuit breaker to open after 2 consecutive browser timeouts")
	}

	// Browser tools are hidden when paused, while local MCP remains available.
	names := toolNamesFromDefs(eng.toolDefs(store.DefaultConfig(), sess))
	if names["ui.get_route"] != 0 || names["api.get"] != 0 {
		t.Fatalf("browser tools should be hidden while paused: %v", names)
	}
	if names["mcp__srv__list_items"] != 1 {
		t.Fatalf("local MCP tool should stay available while browser paused: %v", names)
	}

	// ProbeBrowser should recover when browser responds OK.
	probeDone := make(chan struct{})
	go func() {
		eng.ProbeBrowser(context.Background(), sess, "tab-1")
		close(probeDone)
	}()
	ev := <-sub.Events
	payload := ev.Payload
	callID, _ := payload["callId"].(string)
	deliveryID, _ := payload["deliveryId"].(string)
	if err := eng.SubmitToolResult(sess, "tab-1", ToolResult{CallID: callID, DeliveryID: deliveryID, OK: true}); err != nil {
		t.Fatalf("probe submit failed: %v", err)
	}
	<-probeDone
	if run.browserPaused() {
		t.Fatal("expected circuit breaker to close after successful probe")
	}
}

func TestReadOnlyHidesNavigationAndApiGetAcceptsOperationOrPath(t *testing.T) {
	cat := policy.NewCatalog()
	desc, ok := cat.Lookup("api.get")
	if !ok {
		t.Fatal("api.get missing from catalog")
	}
	if _, err := policy.ValidateArgs(desc, json.RawMessage(`{"operation":"system.status"}`)); err != nil {
		t.Fatalf("api.get operation should be valid: %v", err)
	}
	if _, err := policy.ValidateArgs(desc, json.RawMessage(`{"path":"/api/system/status"}`)); err != nil {
		t.Fatalf("api.get legacy path should be valid: %v", err)
	}
	if _, err := policy.ValidateArgs(desc, json.RawMessage(`{"operation":"system.status","path":"/api/system/status"}`)); err == nil {
		t.Fatal("api.get with both operation and path should fail")
	}
	if _, err := policy.ValidateArgs(desc, json.RawMessage(`{}`)); err == nil {
		t.Fatal("api.get with empty args should fail")
	}

	eng := NewEngine(Options{})
	sess, _ := session.New("tab-1", policy.ModeReadOnly, "t5", "tester")
	names := toolNamesFromDefs(eng.toolDefs(store.DefaultConfig(), sess))
	if names["ui.navigate"] != 0 || names["ui.open_page"] != 0 {
		t.Fatalf("read_only mode must hide R1 navigation tools: %v", names)
	}
	if names["api.get"] != 1 || names["ui.get_route"] != 1 {
		t.Fatalf("read_only mode must keep R0 tools: %v", names)
	}
}
