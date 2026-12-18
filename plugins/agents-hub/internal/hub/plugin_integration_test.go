package hub

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/agents-hub/internal/provider"
)

const (
	testInteropSecret      = "synthetic-internal-secret-for-tests"
	testInteropProviderKey = "synthetic-provider-key-for-tests"
	testInteropRotatedKey  = "synthetic-rotated-provider-key-for-tests"
)

const (
	interopPathStatus  = "api/internal/integration/status"
	interopPathApply   = "api/internal/integration/model/apply"
	interopPathRestore = "api/internal/integration/model/restore"
	interopPathMCPSync = "api/internal/integration/mcp/sync"
)

type hubGatewayCall struct {
	Action  string
	Payload map[string]any
}

type hubGatewayFailure struct {
	Status int
	Body   string
}

type hubGateway struct {
	mu       sync.Mutex
	version  string
	calls    []hubGatewayCall
	failures map[string]hubGatewayFailure
}

func newHubGateway(t *testing.T) (*hubGateway, *httptest.Server) {
	t.Helper()
	gw := &hubGateway{version: "1.2.3", failures: map[string]hubGatewayFailure{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/Plugins/Invoke" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-LWT-Internal-Secret") != testInteropSecret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var env struct {
			PluginID     string `json:"pluginId"`
			ActionOrPath string `json:"actionOrPath"`
			Payload      string `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		payload := map[string]any{}
		if env.Payload != "" {
			_ = json.Unmarshal([]byte(env.Payload), &payload)
		}
		gw.mu.Lock()
		gw.calls = append(gw.calls, hubGatewayCall{Action: env.ActionOrPath, Payload: payload})
		failure, shouldFail := gw.failures[env.ActionOrPath]
		version := gw.version
		gw.mu.Unlock()
		if shouldFail {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(failure.Status)
			_, _ = w.Write([]byte(failure.Body))
			return
		}
		var output any
		switch env.ActionOrPath {
		case interopPathStatus:
			output = map[string]any{
				"ok": true, "plugin": "ui-assistant", "version": version,
				"model": map[string]any{"provider": "openai-compatible", "hasKey": true},
				"mcp":   map[string]any{"serverCount": 0, "toolCount": 0},
			}
		case interopPathApply:
			output = map[string]any{
				"provider": payload["provider"], "baseUrl": payload["baseUrl"],
				"model": payload["model"], "revision": "rev-apply", "applied": true,
				"hasKey": payload["apiKey"] != "" && payload["apiKey"] != nil,
			}
		case interopPathRestore:
			output = map[string]any{"ok": true, "restored": true}
		case interopPathMCPSync:
			count := 0
			if servers, ok := payload["servers"].([]any); ok {
				count = len(servers)
			}
			output = map[string]any{
				"ok": true, "revision": payload["revision"], "saved": count,
				"removed": 0, "servers": []any{}, "toolCount": 3,
			}
		default:
			output = map[string]any{"ok": true}
		}
		rawOutput, _ := json.Marshal(output)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"success": true, "statusCode": http.StatusOK, "output": string(rawOutput),
		})
	}))
	t.Cleanup(srv.Close)
	return gw, srv
}

func (g *hubGateway) setFailure(action string, failure hubGatewayFailure) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failures[action] = failure
}

func (g *hubGateway) clearFailure(action string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.failures, action)
}

func (g *hubGateway) callsFor(action string) []hubGatewayCall {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]hubGatewayCall, 0, len(g.calls))
	for _, call := range g.calls {
		if call.Action == action {
			out = append(out, call)
		}
	}
	return out
}

func newPluginIntegrationServer(t *testing.T) (*hubGateway, *Server) {
	t.Helper()
	gw, host := newHubGateway(t)
	t.Setenv("LWT_HOST_INTERNAL_URL", host.URL)
	t.Setenv("LWT_INTERNAL_SECRET", testInteropSecret)
	srv, _ := newTestServer(t)
	if code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"allowWrites": true, "confirm": true,
	}); code != http.StatusOK {
		t.Fatalf("enable writes = %d: %v", code, body)
	}
	return gw, srv
}

func waitPluginJob(t *testing.T, srv *Server, jobID string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		code, body := do(t, srv, http.MethodGet, "/jobs/"+jobID, nil)
		if code != http.StatusOK {
			t.Fatalf("get job %s = %d: %v", jobID, code, body)
		}
		job, _ := body["job"].(map[string]any)
		state, _ := job["state"].(string)
		switch state {
		case "succeeded", "failed", "cancelled", "interrupted":
			return job
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("job %s did not settle", jobID)
	return nil
}

func findAgentByID(agents []any, id string) map[string]any {
	for _, item := range agents {
		entry, _ := item.(map[string]any)
		if entry["id"] == id {
			return entry
		}
	}
	return nil
}

func TestPluginAgentCatalogProbeAndRejectActions(t *testing.T) {
	gw, srv := newPluginIntegrationServer(t)

	code, body := do(t, srv, http.MethodGet, "/agents?refresh=1", nil)
	if code != http.StatusOK {
		t.Fatalf("agents = %d: %v", code, body)
	}
	agents, _ := body["agents"].([]any)
	entry := findAgentByID(agents, "ui-assistant")
	if entry == nil {
		t.Fatalf("ui-assistant missing from catalog: %v", body)
	}
	if entry["kind"] != "plugin" || entry["source"] != "plugin" || entry["installed"] != true ||
		entry["manageable"] != false || entry["version"] != "1.2.3" ||
		entry["path"] != provider.PluginTargetUIAssistant ||
		entry["configPath"] != provider.PluginTargetUIAssistant {
		t.Fatalf("unexpected ui-assistant status: %+v", entry)
	}

	for _, action := range []string{"install", "update", "uninstall"} {
		code, body := do(t, srv, http.MethodPost, "/agents/ui-assistant/"+action, map[string]any{})
		if code != http.StatusBadRequest || body["code"] != "AGENT_NOT_MANAGEABLE" {
			t.Fatalf("%s on plugin agent = %d: %v", action, code, body)
		}
	}

	// Unavailable gateway leaves the catalog entry offline with a bounded reason.
	gw.setFailure(interopPathStatus, hubGatewayFailure{
		Status: http.StatusBadGateway,
		Body:   `{"error":{"code":"INTEROP_UNAVAILABLE","message":"target offline"}}`,
	})
	status := srv.probePluginAgentStatus(AgentStatus{ID: "ui-assistant", Kind: agentKindPlugin})
	if status.Installed || status.StatusError == "" || status.Source != agentKindPlugin {
		t.Fatalf("offline plugin probe status = %+v", status)
	}
}

func savePluginProvider(t *testing.T, srv *Server, id, model, key string, contextWindow int) map[string]any {
	t.Helper()
	code, body := do(t, srv, http.MethodPut, "/providers/"+id, map[string]any{
		"id": id, "label": "UI Assistant Gateway", "type": "custom", "kind": "openai",
		"baseUrl": "https://example.com/v1", "model": model,
		"contextWindow": contextWindow, "agents": []string{provider.AgentUIAssistant},
		"apiKey": key, "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save plugin provider %s = %d: %v", id, code, body)
	}
	if key != "" && containsText(mustJSON(t, body), key) {
		t.Fatalf("save response echoed provider key")
	}
	return body
}

func containsText(haystack, needle string) bool {
	if needle == "" {
		return false
	}
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}

func TestPluginProviderPreviewActivateDeactivate(t *testing.T) {
	gw, srv := newPluginIntegrationServer(t)
	savePluginProvider(t, srv, "ui-gw", "synthetic-model", testInteropProviderKey, 128000)

	code, preview := do(t, srv, http.MethodPost, "/providers/ui-gw/preview", nil)
	if code != http.StatusOK {
		t.Fatalf("preview = %d: %v", code, preview)
	}
	if containsText(mustJSON(t, preview), testInteropProviderKey) {
		t.Fatal("preview leaked provider key")
	}
	rendered, _ := preview["rendered"].([]any)
	if len(rendered) != 1 {
		t.Fatalf("rendered = %d, want 1", len(rendered))
	}
	first, _ := rendered[0].(map[string]any)
	content, _ := first["content"].(string)
	if first["path"] != "plugin:ui-assistant/api/internal/integration/model" ||
		!containsText(content, `"apiKey": "***"`) ||
		!containsText(content, `"provider": "openai-compatible"`) ||
		containsText(content, testInteropProviderKey) {
		t.Fatalf("unexpected plugin preview: %v", first)
	}
	message, _ := preview["message"].(string)
	if !containsText(message, "API Key 已脱敏为 ***") {
		t.Fatalf("preview message = %q", message)
	}
	if preview["currentProvider"] != "" {
		t.Fatalf("currentProvider = %v, want empty", preview["currentProvider"])
	}

	code, body := do(t, srv, http.MethodPost, "/providers/ui-gw/activate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("activate = %d: %v", code, body)
	}
	jobID, _ := body["jobId"].(string)
	job := waitPluginJob(t, srv, jobID)
	if job["state"] != "succeeded" {
		t.Fatalf("activate job = %v", job)
	}
	result, _ := job["result"].(map[string]any)
	if result["path"] != provider.PluginTargetUIAssistant {
		t.Fatalf("activate result path = %v", result["path"])
	}
	if active := srv.Settings().ActiveByAgent; active[provider.AgentUIAssistant] != "ui-gw" {
		t.Fatalf("activeByAgent after activate = %v", active)
	}
	applyCalls := gw.callsFor(interopPathApply)
	if len(applyCalls) != 1 {
		t.Fatalf("model/apply calls = %d, want 1", len(applyCalls))
	}
	payload := applyCalls[0].Payload
	if payload["source"] != "agents-hub" || payload["profileId"] != "ui-gw" ||
		payload["provider"] != "openai-compatible" || payload["baseUrl"] != "https://example.com/v1" ||
		payload["model"] != "synthetic-model" || payload["apiKey"] != testInteropProviderKey ||
		payload["clearKey"] != false || payload["contextWindow"] != float64(128000) {
		t.Fatalf("unexpected model/apply payload: %v", payload)
	}

	code, body = do(t, srv, http.MethodPost, "/providers/ui-gw/deactivate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("deactivate = %d: %v", code, body)
	}
	jobID, _ = body["jobId"].(string)
	job = waitPluginJob(t, srv, jobID)
	if job["state"] != "succeeded" {
		t.Fatalf("deactivate job = %v", job)
	}
	if active := srv.Settings().ActiveByAgent; active[provider.AgentUIAssistant] != "" {
		t.Fatalf("activeByAgent after deactivate = %v", active)
	}
	restoreCalls := gw.callsFor(interopPathRestore)
	if len(restoreCalls) != 1 || restoreCalls[0].Payload["source"] != "agents-hub" {
		t.Fatalf("unexpected model/restore calls: %v", restoreCalls)
	}
}

func TestPluginProviderFailuresKeepActiveStateAndRollbackEdit(t *testing.T) {
	gw, srv := newPluginIntegrationServer(t)
	savePluginProvider(t, srv, "ui-gw", "synthetic-model", testInteropProviderKey, 128000)
	savePluginProvider(t, srv, "ui-gw-2", "synthetic-model-2", "", 0)

	code, body := do(t, srv, http.MethodPost, "/providers/ui-gw/activate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("activate ui-gw = %d: %v", code, body)
	}
	job := waitPluginJob(t, srv, body["jobId"].(string))
	if job["state"] != "succeeded" {
		t.Fatalf("activate ui-gw job = %v", job)
	}

	failureBody := `{"error":{"code":"INTEROP_UNAVAILABLE","message":"ui-assistant unavailable"}}`
	gw.setFailure(interopPathApply, hubGatewayFailure{Status: http.StatusBadGateway, Body: failureBody})

	code, body = do(t, srv, http.MethodPost, "/providers/ui-gw-2/activate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("activate ui-gw-2 = %d: %v", code, body)
	}
	job = waitPluginJob(t, srv, body["jobId"].(string))
	if job["state"] != "failed" || !containsText(job["error"].(string), "ui-assistant unavailable") {
		t.Fatalf("failed activation job = %v", job)
	}
	if active := srv.Settings().ActiveByAgent; active[provider.AgentUIAssistant] != "ui-gw" {
		t.Fatalf("failed activation changed activeByAgent: %v", active)
	}

	// Editing the active plugin provider while the gateway rejects the reapply
	// must roll back both settings and the rotated credential.
	code, body = do(t, srv, http.MethodPut, "/providers/ui-gw", map[string]any{
		"id": "ui-gw", "label": "UI Assistant Gateway", "type": "custom", "kind": "openai",
		"baseUrl": "https://example.com/v1", "model": "synthetic-model-edited",
		"contextWindow": 64000, "agents": []string{provider.AgentUIAssistant},
		"apiKey": testInteropRotatedKey, "confirm": true,
	})
	if code != http.StatusConflict || body["code"] != "REAPPLY_FAILED" {
		t.Fatalf("active plugin edit with gateway down = %d: %v", code, body)
	}
	found := false
	for _, stored := range srv.Settings().Providers {
		if stored.ID != "ui-gw" {
			continue
		}
		found = true
		if stored.Model != "synthetic-model" || stored.ContextWindow != 128000 {
			t.Fatalf("failed active edit mutated settings: %+v", stored)
		}
	}
	if !found {
		t.Fatal("active provider disappeared after failed edit")
	}
	secrets, err := srv.store.LoadProviderSecrets()
	if err != nil {
		t.Fatal(err)
	}
	if secrets["ui-gw"] != testInteropProviderKey {
		t.Fatal("failed active edit did not restore the previous provider secret")
	}
	if active := srv.Settings().ActiveByAgent; active[provider.AgentUIAssistant] != "ui-gw" {
		t.Fatalf("failed active edit changed activeByAgent: %v", active)
	}

	gw.clearFailure(interopPathApply)
	gw.setFailure(interopPathRestore, hubGatewayFailure{Status: http.StatusBadGateway, Body: failureBody})
	code, body = do(t, srv, http.MethodPost, "/providers/ui-gw/deactivate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("deactivate ui-gw = %d: %v", code, body)
	}
	job = waitPluginJob(t, srv, body["jobId"].(string))
	if job["state"] != "failed" {
		t.Fatalf("failed deactivate job = %v", job)
	}
	if active := srv.Settings().ActiveByAgent; active[provider.AgentUIAssistant] != "ui-gw" {
		t.Fatalf("failed deactivate changed activeByAgent: %v", active)
	}
}

func TestPluginMCPPreviewSyncLedgerAndFailure(t *testing.T) {
	gw, srv := newPluginIntegrationServer(t)

	code, body := do(t, srv, http.MethodPut, "/mcp/servers/srv-a", map[string]any{
		"id": "srv-a", "name": "Srv A", "description": "synthetic server", "transport": "stdio",
		"command": "npx", "args": []string{"-y", "synthetic-mcp"},
		"env": map[string]string{
			"DEMO_TOKEN": "synthetic-mcp-secret-value",
			"LOG_LEVEL":  "info",
		},
		"confirm": true,
	})
	if code != http.StatusOK || containsText(mustJSON(t, body), "synthetic-mcp-secret-value") {
		t.Fatalf("save MCP server = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPut, "/mcp/bindings", map[string]any{
		"bindings": map[string]any{"srv-a": []string{provider.AgentUIAssistant}},
	})
	if code != http.StatusOK {
		t.Fatalf("save MCP bindings = %d: %v", code, body)
	}

	code, mcpInfo := do(t, srv, http.MethodGet, "/mcp?refresh=1", nil)
	if code != http.StatusOK {
		t.Fatalf("get MCP = %d: %v", code, mcpInfo)
	}
	agents, _ := mcpInfo["agents"].([]any)
	pluginAgent := findAgentByID(agents, provider.AgentUIAssistant)
	if pluginAgent == nil || pluginAgent["installed"] != true ||
		pluginAgent["configPath"] != provider.PluginTargetUIAssistant ||
		pluginAgent["format"] != provider.PluginTargetUIAssistant {
		t.Fatalf("unexpected ui-assistant MCP agent view: %+v", pluginAgent)
	}

	code, preview := do(t, srv, http.MethodGet, "/mcp/preview?agent="+provider.AgentUIAssistant, nil)
	if code != http.StatusOK {
		t.Fatalf("plugin MCP preview = %d: %v", code, preview)
	}
	content, _ := preview["content"].(string)
	if preview["path"] != provider.PluginTargetUIAssistant ||
		preview["format"] != provider.PluginTargetUIAssistant ||
		containsText(content, "synthetic-mcp-secret-value") ||
		!containsText(content, `"DEMO_TOKEN": "***"`) ||
		!containsText(content, `"LOG_LEVEL": "info"`) {
		t.Fatalf("unexpected plugin MCP preview: %v", preview)
	}

	code, syncBody := do(t, srv, http.MethodPost, "/mcp/sync", map[string]any{
		"forceAll": true, "agents": []string{provider.AgentUIAssistant},
	})
	if code != http.StatusOK {
		t.Fatalf("MCP sync = %d: %v", code, syncBody)
	}
	results, _ := syncBody["results"].([]any)
	if len(results) != 1 {
		t.Fatalf("MCP sync results = %d, want 1", len(results))
	}
	result, _ := results[0].(map[string]any)
	written, _ := result["written"].([]any)
	if result["agent"] != provider.AgentUIAssistant || result["status"] != "synced" ||
		len(written) != 1 || written[0] != "srv-a" {
		t.Fatalf("unexpected plugin MCP sync result: %v", result)
	}
	syncCalls := gw.callsFor(interopPathMCPSync)
	if len(syncCalls) != 1 {
		t.Fatalf("mcp/sync gateway calls = %d, want 1", len(syncCalls))
	}
	payload := syncCalls[0].Payload
	if payload["source"] != "agents-hub" || !containsText(payload["revision"].(string), "sha256:") {
		t.Fatalf("unexpected mcp/sync payload metadata: %v", payload)
	}
	servers, _ := payload["servers"].([]any)
	if len(servers) != 1 {
		t.Fatalf("mcp/sync servers = %d, want 1", len(servers))
	}
	srvPayload, _ := servers[0].(map[string]any)
	env, _ := srvPayload["env"].(map[string]any)
	if srvPayload["id"] != "srv-a" || env["DEMO_TOKEN"] != "synthetic-mcp-secret-value" ||
		env["LOG_LEVEL"] != "info" {
		t.Fatalf("unexpected mcp/sync server payload: %v", srvPayload)
	}
	st, err := srv.mcpStore()
	if err != nil {
		t.Fatal(err)
	}
	ledger, err := st.LoadManaged()
	if err != nil {
		t.Fatal(err)
	}
	if ids := ledger[provider.AgentUIAssistant]; len(ids) != 1 || ids[0] != "srv-a" {
		t.Fatalf("managed ledger after sync = %v", ledger)
	}

	// A failed second sync must not advance the managed ledger.
	code, body = do(t, srv, http.MethodPut, "/mcp/servers/srv-b", map[string]any{
		"id": "srv-b", "name": "Srv B", "transport": "http",
		"url": "https://example.com/mcp", "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save srv-b = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPut, "/mcp/bindings", map[string]any{
		"bindings": map[string]any{"srv-a": []string{provider.AgentUIAssistant}, "srv-b": []string{provider.AgentUIAssistant}},
	})
	if code != http.StatusOK {
		t.Fatalf("save MCP bindings = %d: %v", code, body)
	}
	gw.setFailure(interopPathMCPSync, hubGatewayFailure{
		Status: http.StatusBadGateway,
		Body:   `{"error":{"code":"INTEROP_UNAVAILABLE","message":"ui-assistant unavailable"}}`,
	})
	code, syncBody = do(t, srv, http.MethodPost, "/mcp/sync", map[string]any{
		"forceAll": true, "agents": []string{provider.AgentUIAssistant},
	})
	if code != http.StatusOK {
		t.Fatalf("failed MCP sync = %d: %v", code, syncBody)
	}
	failedResults, _ := syncBody["results"].([]any)
	if len(failedResults) != 1 {
		t.Fatalf("failed sync results = %d, want 1", len(failedResults))
	}
	failed, _ := failedResults[0].(map[string]any)
	if failed["status"] != "error" || !containsText(failed["error"].(string), "ui-assistant unavailable") {
		t.Fatalf("unexpected failed sync result: %v", failed)
	}
	ledger, err = st.LoadManaged()
	if err != nil {
		t.Fatal(err)
	}
	if ids := ledger[provider.AgentUIAssistant]; len(ids) != 1 || ids[0] != "srv-a" {
		t.Fatalf("failed sync mutated managed ledger: %v", ledger)
	}
}
