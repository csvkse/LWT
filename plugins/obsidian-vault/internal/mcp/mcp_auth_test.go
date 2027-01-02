package mcp

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"lwt/obsidian-vault/internal/auth"
	"lwt/obsidian-vault/internal/service"
	"lwt/obsidian-vault/internal/store"
)

type mcpTestEnv struct {
	handler    *Handler
	svc        *service.VaultService
	tokens     *auth.TokenStore
	audit      *auth.AuditLogger
	vault1ID   string
	vault2ID   string
	vault1Root string
	vault2Root string
	outsideDir string
}

func setupMCPTestEnv(t *testing.T) *mcpTestEnv {
	t.Helper()
	stateDir := t.TempDir()
	vault1Root := filepath.Join(t.TempDir(), "vault1")
	vault2Root := filepath.Join(t.TempDir(), "vault2")
	outsideDir := t.TempDir()

	for _, dir := range []string{
		filepath.Join(vault1Root, "public", "sub"),
		filepath.Join(vault1Root, "private"),
		filepath.Join(vault1Root, ".obsidian"),
		filepath.Join(vault2Root, "docs"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	writeMCPTestFile(t, filepath.Join(vault1Root, "public", "welcome.md"), `---
title: Welcome
status: active
tags:
  - public-tag
---
# Intro
Hello [[sub/guide]] and [[private/secret]].

## Details
Original details line.
`)
	writeMCPTestFile(t, filepath.Join(vault1Root, "public", "sub", "guide.md"), `---
title: Guide
---
# Guide
Some #guide-tag content for search.
`)
	writeMCPTestFile(t, filepath.Join(vault1Root, "private", "secret.md"), `---
title: Secret
tags:
  - secret-tag
---
# Secret
Top secret keyword_xyz content.
`)
	writeMCPTestFile(t, filepath.Join(vault1Root, ".obsidian", "app.json"), `{"strictLineBreaks":true}`)
	writeMCPTestFile(t, filepath.Join(vault2Root, "docs", "other.md"), "# Other Vault\nOther content.\n")
	writeMCPTestFile(t, filepath.Join(outsideDir, "outside.md"), "# Outside\nEscaped secret.\n")

	// Create a symlink inside public/ pointing outside vault1Root to test realpath escape defense
	_ = os.Symlink(filepath.Join(outsideDir, "outside.md"), filepath.Join(vault1Root, "public", "escape.md"))

	st, err := store.New(stateDir)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	ts, err := auth.NewTokenStore(stateDir)
	if err != nil {
		t.Fatalf("auth.NewTokenStore: %v", err)
	}
	al, err := auth.NewAuditLogger(stateDir)
	if err != nil {
		t.Fatalf("auth.NewAuditLogger: %v", err)
	}
	svc := service.NewVaultService(st)
	t.Cleanup(func() { svc.Close() })

	v1, err := svc.RegisterVault("Vault One", vault1Root, false, nil)
	if err != nil {
		t.Fatalf("RegisterVault 1: %v", err)
	}
	v2, err := svc.RegisterVault("Vault Two", vault2Root, false, nil)
	if err != nil {
		t.Fatalf("RegisterVault 2: %v", err)
	}
	waitVaultIndexed(t, svc, v1.ID)
	waitVaultIndexed(t, svc, v2.ID)

	h := NewHandlerWithAuth(svc, ts, auth.NewAuthorizer(), auth.NewRateLimiter(), al)
	return &mcpTestEnv{
		handler:    h,
		svc:        svc,
		tokens:     ts,
		audit:      al,
		vault1ID:   v1.ID,
		vault2ID:   v2.ID,
		vault1Root: vault1Root,
		vault2Root: vault2Root,
		outsideDir: outsideDir,
	}
}

func waitVaultIndexed(t *testing.T, svc *service.VaultService, vaultID string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		v, err := svc.GetVault(vaultID)
		if err == nil && !v.Indexing {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("vault %s did not finish indexing within timeout", vaultID)
}

func writeMCPTestFile(t *testing.T, p, content string) {
	t.Helper()
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

type rpcTestResp struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

func callMCP(t *testing.T, h http.Handler, method string, params any, token string, extraHeaders map[string]string) (*httptest.ResponseRecorder, rpcTestResp) {
	t.Helper()
	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  method,
	}
	if params != nil {
		payload["params"] = params
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal rpc: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	var resp rpcTestResp
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode rpc response (status=%d body=%s): %v", rr.Code, rr.Body.String(), err)
	}
	return rr, resp
}

func decodeToolNames(t *testing.T, raw json.RawMessage) []string {
	t.Helper()
	var res struct {
		Tools []toolDef `json:"tools"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("decode tools/list: %v (raw=%s)", err, string(raw))
	}
	names := make([]string, len(res.Tools))
	for i, td := range res.Tools {
		names[i] = td.Name
	}
	return names
}

func decodeToolCallText(t *testing.T, raw json.RawMessage) (string, bool) {
	t.Helper()
	var res toolCallResult
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("decode toolCallResult: %v (raw=%s)", err, string(raw))
	}
	if len(res.Content) == 0 {
		return "", res.IsError
	}
	return res.Content[0].Text, res.IsError
}

func TestMCPInternalDirectCallAndCapabilities(t *testing.T) {
	env := setupMCPTestEnv(t)

	// 1. initialize advertises tools + resources capabilities
	rr, resp := callMCP(t, env.handler, "initialize", map[string]any{}, "", nil)
	if rr.Code != http.StatusOK || resp.Error != nil {
		t.Fatalf("initialize failed: status=%d err=%+v", rr.Code, resp.Error)
	}
	var initRes struct {
		Capabilities struct {
			Tools     map[string]any `json:"tools"`
			Resources struct {
				Subscribe   bool `json:"subscribe"`
				ListChanged bool `json:"listChanged"`
			} `json:"resources"`
		} `json:"capabilities"`
	}
	if err := json.Unmarshal(resp.Result, &initRes); err != nil {
		t.Fatalf("decode initialize: %v", err)
	}
	if initRes.Capabilities.Tools == nil || initRes.Capabilities.Resources.Subscribe || !initRes.Capabilities.Resources.ListChanged {
		t.Fatalf("unexpected capabilities: %s", string(resp.Result))
	}

	// 2. Host internal direct call (no Bearer token) sees all 14 tools
	_, listResp := callMCP(t, env.handler, "tools/list", nil, "", nil)
	if listResp.Error != nil {
		t.Fatalf("internal tools/list error: %+v", listResp.Error)
	}
	names := decodeToolNames(t, listResp.Result)
	if len(names) != 14 {
		t.Fatalf("expected 14 tools for internal caller, got %d: %v", len(names), names)
	}
	for _, want := range []string{
		"obsidian_list_vaults",
		"obsidian_list_tree",
		"obsidian_list_folder",
		"obsidian_search",
		"obsidian_read_note",
		"obsidian_get_links",
		"obsidian_query_graph",
		"obsidian_list_tags",
		"obsidian_create_note",
		"obsidian_update_note",
		"obsidian_patch_note",
		"obsidian_move_note",
		"obsidian_trash_note",
		"obsidian_batch_notes",
	} {
		if !slices.Contains(names, want) {
			t.Fatalf("missing expected tool %q in %v", want, names)
		}
	}

	// 3. Ingress plugin_bearer mode without Bearer token MUST fail with 401 / -32001
	rr401, errResp := callMCP(t, env.handler, "tools/list", nil, "", map[string]string{
		"X-LWT-Auth-Mode": "plugin_bearer",
	})
	if rr401.Code != http.StatusUnauthorized || errResp.Error == nil || errResp.Error.Code != rpcCodeUnauthorized {
		t.Fatalf("expected 401/-32001 for missing plugin_bearer token, got status=%d err=%+v", rr401.Code, errResp.Error)
	}
}

func TestMCPDynamicToolsListCropping(t *testing.T) {
	env := setupMCPTestEnv(t)

	// 1. Read-only preset token: only 8 read tools visible, all 6 write/delete/batch tools hidden
	_, roKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "mcp-ro",
		Preset: auth.PresetReadonlyAssistant,
		VaultScopes: []auth.VaultScope{
			{VaultID: env.vault1ID, AllowedPrefixes: []string{"public"}},
		},
	})
	if err != nil {
		t.Fatalf("create ro token: %v", err)
	}

	_, resp := callMCP(t, env.handler, "tools/list", nil, roKey, nil)
	if resp.Error != nil {
		t.Fatalf("ro tools/list error: %+v", resp.Error)
	}
	roNames := decodeToolNames(t, resp.Result)
	if len(roNames) != 8 {
		t.Fatalf("expected 8 read tools for readonly_assistant, got %d: %v", len(roNames), roNames)
	}
	for _, hidden := range []string{
		"obsidian_create_note",
		"obsidian_update_note",
		"obsidian_patch_note",
		"obsidian_move_note",
		"obsidian_trash_note",
		"obsidian_batch_notes",
	} {
		if slices.Contains(roNames, hidden) {
			t.Fatalf("read-only token must not see write/delete tool %q", hidden)
		}
	}

	// 2. allowedTools whitelist further narrows tools/list
	_, narrowKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:         "mcp-narrow",
		Preset:       auth.PresetReadonlyAssistant,
		AllowedTools: []string{"obsidian_list_vaults", "obsidian_read_note"},
		VaultScopes: []auth.VaultScope{
			{VaultID: env.vault1ID, AllowedPrefixes: []string{"public"}},
		},
	})
	if err != nil {
		t.Fatalf("create narrow token: %v", err)
	}
	_, narrowResp := callMCP(t, env.handler, "tools/list", nil, narrowKey, nil)
	narrowNames := decodeToolNames(t, narrowResp.Result)
	if len(narrowNames) != 2 || !slices.Contains(narrowNames, "obsidian_list_vaults") || !slices.Contains(narrowNames, "obsidian_read_note") {
		t.Fatalf("expected only 2 allowedTools, got %v", narrowNames)
	}

	// 3. Editor token whose vaults are all readOnlyOverride=true hides write/delete tools
	_, roOverrideKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "mcp-editor-ro-override",
		Preset: auth.PresetVaultMaintainer,
		VaultScopes: []auth.VaultScope{
			{VaultID: env.vault1ID, AllowedPrefixes: []string{"public"}, ReadOnlyOverride: true},
		},
	})
	if err != nil {
		t.Fatalf("create ro-override token: %v", err)
	}
	_, ovResp := callMCP(t, env.handler, "tools/list", nil, roOverrideKey, nil)
	ovNames := decodeToolNames(t, ovResp.Result)
	for _, hidden := range []string{
		"obsidian_create_note",
		"obsidian_update_note",
		"obsidian_patch_note",
		"obsidian_move_note",
		"obsidian_trash_note",
	} {
		if slices.Contains(ovNames, hidden) {
			t.Fatalf("readOnlyOverride token must hide write/delete tool %q, got %v", hidden, ovNames)
		}
	}
}

func TestMCPFiveStepAuthzAndForbidden32003(t *testing.T) {
	env := setupMCPTestEnv(t)

	// Token without mcp:invoke -> -32003 on authentication
	_, noMcpKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:           "no-mcp",
		Channels:       []string{auth.ChannelMCP},
		Capabilities:   []string{auth.CapVaultRead, auth.CapNoteRead},
		AllowAllVaults: true,
	})
	if err != nil {
		t.Fatalf("create no-mcp token: %v", err)
	}
	_, noMcpResp := callMCP(t, env.handler, "tools/list", nil, noMcpKey, nil)
	if noMcpResp.Error == nil || noMcpResp.Error.Code != rpcCodeForbidden {
		t.Fatalf("missing mcp:invoke expected -32003, got %+v", noMcpResp.Error)
	}

	// Read-only token scoped to vault1 public/ (denying private/)
	roRec, roKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "ro-scoped",
		Preset: auth.PresetReadonlyAssistant,
		VaultScopes: []auth.VaultScope{
			{
				VaultID:         env.vault1ID,
				AllowedPrefixes: []string{"public"},
				DeniedPrefixes:  []string{"private"},
			},
		},
	})
	if err != nil {
		t.Fatalf("create ro-scoped token: %v", err)
	}

	// Unauthorized tools/call attempts MUST all return JSON-RPC -32003
	forbiddenCalls := []struct {
		desc string
		name string
		args map[string]any
	}{
		{
			desc: "readonly calling create_note (missing capability)",
			name: "obsidian_create_note",
			args: map[string]any{"vault": env.vault1ID, "path": "public/new.md", "content": "hi"},
		},
		{
			desc: "readonly calling patch_note (missing capability)",
			name: "obsidian_patch_note",
			args: map[string]any{"vault": env.vault1ID, "path": "public/welcome.md", "op": "append", "content": "x"},
		},
		{
			desc: "readonly calling trash_note (missing capability)",
			name: "obsidian_trash_note",
			args: map[string]any{"vault": env.vault1ID, "path": "public/welcome.md"},
		},
		{
			desc: "unauthorized vault2",
			name: "obsidian_read_note",
			args: map[string]any{"vault": env.vault2ID, "path": "docs/other.md"},
		},
		{
			desc: "denied prefix private/secret.md",
			name: "obsidian_read_note",
			args: map[string]any{"vault": env.vault1ID, "path": "private/secret.md"},
		},
		{
			desc: "protected .obsidian path",
			name: "obsidian_read_note",
			args: map[string]any{"vault": env.vault1ID, "path": ".obsidian/app.json"},
		},
		{
			desc: "path traversal ..",
			name: "obsidian_read_note",
			args: map[string]any{"vault": env.vault1ID, "path": "public/../../etc/passwd"},
		},
		{
			desc: "symlink realpath escape",
			name: "obsidian_read_note",
			args: map[string]any{"vault": env.vault1ID, "path": "public/escape.md"},
		},
	}

	for _, tc := range forbiddenCalls {
		_, resp := callMCP(t, env.handler, "tools/call", map[string]any{
			"name":      tc.name,
			"arguments": tc.args,
		}, roKey, nil)
		if resp.Error == nil || resp.Error.Code != rpcCodeForbidden {
			t.Fatalf("[%s] expected -32003, got result=%s err=%+v", tc.desc, string(resp.Result), resp.Error)
		}
	}

	// Verify audit logs recorded deny entries for roRec without leaking raw token
	entries, err := env.audit.Query(auth.AuditQuery{
		TokenID: roRec.ID,
		Channel: auth.ChannelMCP,
		Outcome: "deny",
		Limit:   50,
	})
	if err != nil {
		t.Fatalf("audit.Query: %v", err)
	}
	if len(entries) < len(forbiddenCalls) {
		t.Fatalf("expected at least %d deny audit entries, got %d", len(forbiddenCalls), len(entries))
	}
	for _, e := range entries {
		if strings.Contains(e.Reason, roKey) || strings.Contains(e.Path, roKey) {
			t.Fatalf("audit log leaked raw token: %+v", e)
		}
	}

	// Allowed tool call: allowedTools whitelist enforcement (-32003 when tool not in allowedTools)
	_, narrowKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:           "narrow-call",
		Preset:         auth.PresetReadonlyAssistant,
		AllowedTools:   []string{"obsidian_read_note"},
		AllowAllVaults: true,
	})
	if err != nil {
		t.Fatalf("create narrow-call token: %v", err)
	}
	_, blockedToolResp := callMCP(t, env.handler, "tools/call", map[string]any{
		"name":      "obsidian_search",
		"arguments": map[string]any{"vault": env.vault1ID, "q": "guide"},
	}, narrowKey, nil)
	if blockedToolResp.Error == nil || blockedToolResp.Error.Code != rpcCodeForbidden {
		t.Fatalf("disallowed tool expected -32003, got %+v", blockedToolResp.Error)
	}
}

func TestMCPNewToolsAndSoftDeleteOnly(t *testing.T) {
	env := setupMCPTestEnv(t)

	_, maintKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "mcp-maintainer",
		Preset: auth.PresetVaultMaintainer,
		VaultScopes: []auth.VaultScope{
			{
				VaultID:         env.vault1ID,
				AllowedPrefixes: []string{"public"},
				DeniedPrefixes:  []string{"private"},
			},
		},
	})
	if err != nil {
		t.Fatalf("create maintainer token: %v", err)
	}

	// 1. obsidian_list_tree hides private/
	_, resp := callMCP(t, env.handler, "tools/call", map[string]any{
		"name":      "obsidian_list_tree",
		"arguments": map[string]any{"vault": env.vault1ID, "prefix": "public", "depth": 3, "includeFiles": true},
	}, maintKey, nil)
	if resp.Error != nil {
		t.Fatalf("obsidian_list_tree error: %+v", resp.Error)
	}
	text, isErr := decodeToolCallText(t, resp.Result)
	if isErr || !strings.Contains(text, "public/welcome.md") || strings.Contains(text, "private/secret.md") {
		t.Fatalf("unexpected list_tree output (isErr=%v): %s", isErr, text)
	}

	// 2. obsidian_query_graph filters private/secret.md
	_, resp = callMCP(t, env.handler, "tools/call", map[string]any{
		"name":      "obsidian_query_graph",
		"arguments": map[string]any{"vault": env.vault1ID, "center": "public/welcome.md", "depth": 2},
	}, maintKey, nil)
	if resp.Error != nil {
		t.Fatalf("obsidian_query_graph error: %+v", resp.Error)
	}
	text, isErr = decodeToolCallText(t, resp.Result)
	if isErr || !strings.Contains(text, "public/welcome.md") || strings.Contains(text, "private/secret.md") {
		t.Fatalf("unexpected query_graph output (isErr=%v): %s", isErr, text)
	}

	// 3. obsidian_list_tags filters secret-tag
	_, resp = callMCP(t, env.handler, "tools/call", map[string]any{
		"name":      "obsidian_list_tags",
		"arguments": map[string]any{"vault": env.vault1ID},
	}, maintKey, nil)
	if resp.Error != nil {
		t.Fatalf("obsidian_list_tags error: %+v", resp.Error)
	}
	text, isErr = decodeToolCallText(t, resp.Result)
	if isErr || !strings.Contains(text, "public-tag") || strings.Contains(text, "secret-tag") {
		t.Fatalf("unexpected list_tags output (isErr=%v): %s", isErr, text)
	}

	// 4. obsidian_patch_note (append + merge_frontmatter)
	_, resp = callMCP(t, env.handler, "tools/call", map[string]any{
		"name": "obsidian_patch_note",
		"arguments": map[string]any{
			"vault":       env.vault1ID,
			"path":        "public/welcome.md",
			"op":          "merge_frontmatter",
			"frontmatter": map[string]any{"patched": true},
		},
	}, maintKey, nil)
	if resp.Error != nil {
		t.Fatalf("obsidian_patch_note error: %+v", resp.Error)
	}
	text, isErr = decodeToolCallText(t, resp.Result)
	if isErr || !strings.Contains(text, "etagAfter") {
		t.Fatalf("unexpected patch_note output (isErr=%v): %s", isErr, text)
	}

	// 5. obsidian_batch_notes (create + read + denied private read)
	_, resp = callMCP(t, env.handler, "tools/call", map[string]any{
		"name": "obsidian_batch_notes",
		"arguments": map[string]any{
			"vault": env.vault1ID,
			"operations": []map[string]any{
				{"op": "create", "path": "public/batch1.md", "content": "# Batch 1\nBody."},
				{"op": "read", "path": "public/batch1.md"},
				{"op": "read", "path": "private/secret.md"},
			},
		},
	}, maintKey, nil)
	if resp.Error != nil {
		t.Fatalf("obsidian_batch_notes error: %+v", resp.Error)
	}
	text, isErr = decodeToolCallText(t, resp.Result)
	if isErr || !strings.Contains(text, "Batch 1") || strings.Contains(text, "keyword_xyz") || !strings.Contains(text, "Forbidden") {
		t.Fatalf("unexpected batch_notes output (isErr=%v): %s", isErr, text)
	}

	// 6. obsidian_move_note: bidirectional check (public -> private denied with -32003; public -> public allowed)
	_, moveDeny := callMCP(t, env.handler, "tools/call", map[string]any{
		"name":      "obsidian_move_note",
		"arguments": map[string]any{"vault": env.vault1ID, "from": "public/batch1.md", "to": "private/escaped.md"},
	}, maintKey, nil)
	if moveDeny.Error == nil || moveDeny.Error.Code != rpcCodeForbidden {
		t.Fatalf("move into denied prefix expected -32003, got %+v", moveDeny.Error)
	}
	_, moveOK := callMCP(t, env.handler, "tools/call", map[string]any{
		"name":      "obsidian_move_note",
		"arguments": map[string]any{"vault": env.vault1ID, "from": "public/batch1.md", "to": "public/batch1-renamed.md"},
	}, maintKey, nil)
	if moveOK.Error != nil {
		t.Fatalf("allowed move failed: %+v", moveOK.Error)
	}
	text, isErr = decodeToolCallText(t, moveOK.Result)
	if isErr || !strings.Contains(text, "public/batch1-renamed.md") {
		t.Fatalf("unexpected move output (isErr=%v): %s", isErr, text)
	}

	// 7. obsidian_trash_note: soft-delete ONLY into .trash/, even if permanent=true is passed
	_, trashResp := callMCP(t, env.handler, "tools/call", map[string]any{
		"name":      "obsidian_trash_note",
		"arguments": map[string]any{"vault": env.vault1ID, "path": "public/batch1-renamed.md", "permanent": true},
	}, maintKey, nil)
	if trashResp.Error != nil {
		t.Fatalf("obsidian_trash_note error: %+v", trashResp.Error)
	}
	text, isErr = decodeToolCallText(t, trashResp.Result)
	if isErr || !strings.Contains(text, ".trash/") {
		t.Fatalf("expected soft delete into .trash/, got (isErr=%v): %s", isErr, text)
	}
	if _, err := os.Stat(filepath.Join(env.vault1Root, "public", "batch1-renamed.md")); !os.IsNotExist(err) {
		t.Fatalf("expected trashed note to be removed from original path")
	}
}

func TestMCPResourcesAndForbidden32003(t *testing.T) {
	env := setupMCPTestEnv(t)

	_, roKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "mcp-res-ro",
		Preset: auth.PresetReadonlyAssistant,
		VaultScopes: []auth.VaultScope{
			{
				VaultID:         env.vault1ID,
				AllowedPrefixes: []string{"public"},
				DeniedPrefixes:  []string{"private"},
			},
		},
	})
	if err != nil {
		t.Fatalf("create ro token: %v", err)
	}

	// 1. resources/templates/list
	_, tplResp := callMCP(t, env.handler, "resources/templates/list", nil, roKey, nil)
	if tplResp.Error != nil || !strings.Contains(string(tplResp.Result), "obsidian://vault/{vaultId}/note/{path}") {
		t.Fatalf("resources/templates/list unexpected: err=%+v res=%s", tplResp.Error, string(tplResp.Result))
	}

	// 2. resources/list returns vaults + authorized tree + authorized recent notes (no vault2, no private/secret.md)
	_, listResp := callMCP(t, env.handler, "resources/list", nil, roKey, nil)
	if listResp.Error != nil {
		t.Fatalf("resources/list error: %+v", listResp.Error)
	}
	listJSON := string(listResp.Result)
	for _, want := range []string{
		"obsidian://vaults",
		"obsidian://vault/" + env.vault1ID + "/tree",
		"obsidian://vault/" + env.vault1ID + "/note/public/welcome.md",
	} {
		if !strings.Contains(listJSON, want) {
			t.Fatalf("resources/list missing %q in %s", want, listJSON)
		}
	}
	if strings.Contains(listJSON, env.vault2ID) || strings.Contains(listJSON, "private/secret.md") {
		t.Fatalf("resources/list leaked unauthorized resource: %s", listJSON)
	}

	// 3. resources/read authorized URIs succeed (and obsidian://vaults hides rootPath)
	_, vaultsRes := callMCP(t, env.handler, "resources/read", map[string]any{"uri": "obsidian://vaults"}, roKey, nil)
	if vaultsRes.Error != nil || strings.Contains(string(vaultsRes.Result), env.vault1Root) || strings.Contains(string(vaultsRes.Result), env.vault2ID) {
		t.Fatalf("resources/read obsidian://vaults unexpected: err=%+v res=%s", vaultsRes.Error, string(vaultsRes.Result))
	}
	_, noteRes := callMCP(t, env.handler, "resources/read", map[string]any{
		"uri": "obsidian://vault/" + env.vault1ID + "/note/public/welcome.md",
	}, roKey, nil)
	if noteRes.Error != nil || !strings.Contains(string(noteRes.Result), "Original details line") {
		t.Fatalf("resources/read authorized note failed: err=%+v res=%s", noteRes.Error, string(noteRes.Result))
	}

	// 4. resources/read unauthorized URIs MUST return JSON-RPC -32003
	forbiddenURIs := []string{
		"obsidian://vault/" + env.vault2ID + "/tree",
		"obsidian://vault/" + env.vault2ID + "/note/docs/other.md",
		"obsidian://vault/" + env.vault1ID + "/note/private/secret.md",
		"obsidian://vault/" + env.vault1ID + "/note/.obsidian/app.json",
		"obsidian://vault/" + env.vault1ID + "/note/public/%2e%2e/private/secret.md",
		"obsidian://vault/" + env.vault1ID + "/note/public/escape.md",
	}
	for _, uri := range forbiddenURIs {
		_, resp := callMCP(t, env.handler, "resources/read", map[string]any{"uri": uri}, roKey, nil)
		if resp.Error == nil || resp.Error.Code != rpcCodeForbidden {
			t.Fatalf("resources/read %q expected -32003, got res=%s err=%+v", uri, string(resp.Result), resp.Error)
		}
	}
}

func TestMCPRateLimit(t *testing.T) {
	env := setupMCPTestEnv(t)

	_, limitedKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:           "mcp-rl",
		Preset:         auth.PresetReadonlyAssistant,
		AllowAllVaults: true,
		RateLimit: auth.RateLimitConfig{
			RequestsPerMinute: 2,
			WritesPerMinute:   1,
		},
	})
	if err != nil {
		t.Fatalf("create rl token: %v", err)
	}

	for i := 0; i < 2; i++ {
		rr, resp := callMCP(t, env.handler, "tools/list", nil, limitedKey, nil)
		if rr.Code != http.StatusOK || resp.Error != nil {
			t.Fatalf("req %d expected 200, got status=%d err=%+v", i+1, rr.Code, resp.Error)
		}
	}
	rr429, resp429 := callMCP(t, env.handler, "tools/list", nil, limitedKey, nil)
	if rr429.Code != http.StatusTooManyRequests || rr429.Header().Get("Retry-After") == "" || resp429.Error == nil || resp429.Error.Code != rpcCodeRateLimited {
		t.Fatalf("3rd req expected 429/-32029 with Retry-After, got status=%d Retry-After=%q err=%+v", rr429.Code, rr429.Header().Get("Retry-After"), resp429.Error)
	}
}
