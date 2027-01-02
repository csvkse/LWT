package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lwt/obsidian-vault/internal/auth"
	"lwt/obsidian-vault/internal/service"
	"lwt/obsidian-vault/internal/store"
)

type testEnv struct {
	srv        *Server
	svc        *service.VaultService
	tokens     *auth.TokenStore
	audit      *auth.AuditLogger
	vault1ID   string
	vault2ID   string
	vault1Root string
	vault2Root string
}

func setupExtTestEnv(t *testing.T) *testEnv {
	t.Helper()
	stateDir := t.TempDir()
	vault1Root := filepath.Join(t.TempDir(), "vault1")
	vault2Root := filepath.Join(t.TempDir(), "vault2")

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

	writeTestFile(t, filepath.Join(vault1Root, "public", "welcome.md"), `---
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
	writeTestFile(t, filepath.Join(vault1Root, "public", "sub", "guide.md"), `---
title: Guide
---
# Guide
Some #guide-tag content for search.
`)
	writeTestFile(t, filepath.Join(vault1Root, "private", "secret.md"), `---
title: Secret
tags:
  - secret-tag
---
# Secret
Top secret keyword_xyz content.
`)
	writeTestFile(t, filepath.Join(vault1Root, ".obsidian", "app.json"), `{"strictLineBreaks":true}`)
	writeTestFile(t, filepath.Join(vault2Root, "docs", "other.md"), "# Other Vault\nOther content.\n")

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

	srv := NewWithAuth(svc, ts, auth.NewAuthorizer(), auth.NewRateLimiter(), al)
	return &testEnv{
		srv:        srv,
		svc:        svc,
		tokens:     ts,
		audit:      al,
		vault1ID:   v1.ID,
		vault2ID:   v2.ID,
		vault1Root: vault1Root,
		vault2Root: vault2Root,
	}
}

func writeTestFile(t *testing.T, p, content string) {
	t.Helper()
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func doJSONReq(t *testing.T, h http.Handler, method, target string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req := httptest.NewRequest(method, target, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

func TestAdminApiKeysLifecycleAndExternalTokenRejection(t *testing.T) {
	env := setupExtTestEnv(t)

	// 1. GET /api/v1/api-keys/presets
	rr := doJSONReq(t, env.srv, http.MethodGet, "/api/v1/api-keys/presets", nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("presets status=%d body=%s", rr.Code, rr.Body.String())
	}
	var presetsResp struct {
		Presets      map[string][]string `json:"presets"`
		Capabilities []string            `json:"capabilities"`
		Channels     []string            `json:"channels"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &presetsResp); err != nil {
		t.Fatalf("decode presets: %v", err)
	}
	if len(presetsResp.Presets) < 4 || len(presetsResp.Capabilities) == 0 {
		t.Fatalf("unexpected presets payload: %+v", presetsResp)
	}

	// 2. POST /api/v1/api-keys
	rr = doJSONReq(t, env.srv, http.MethodPost, "/api/v1/api-keys", map[string]any{
		"name":   "ci-reader",
		"preset": auth.PresetReadonlyAssistant,
		"vaultScopes": []map[string]any{
			{"vaultId": env.vault1ID, "allowedPrefixes": []string{"public"}},
		},
	}, nil)
	if rr.Code != http.StatusCreated {
		t.Fatalf("create key status=%d body=%s", rr.Code, rr.Body.String())
	}
	var createResp struct {
		Key    auth.ApiKeyRecord `json:"key"`
		RawKey string            `json:"rawKey"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &createResp); err != nil {
		t.Fatalf("decode create key: %v", err)
	}
	if !strings.HasPrefix(createResp.RawKey, auth.TokenPrefix) {
		t.Fatalf("expected rawKey with prefix %q, got %q", auth.TokenPrefix, createResp.RawKey)
	}
	if createResp.Key.KeyHash != "" {
		t.Fatalf("expected redacted keyHash, got non-empty")
	}
	keyID := createResp.Key.ID
	rawKey := createResp.RawKey

	// 3. External Bearer lwt_obs_* token MUST be rejected with 403 on all admin key/audit endpoints
	extAuth := map[string]string{"Authorization": "Bearer " + rawKey}
	adminTargets := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/api-keys"},
		{http.MethodPost, "/api/v1/api-keys"},
		{http.MethodGet, "/api/v1/api-keys/" + keyID},
		{http.MethodPut, "/api/v1/api-keys/" + keyID},
		{http.MethodDelete, "/api/v1/api-keys/" + keyID},
		{http.MethodPost, "/api/v1/api-keys/" + keyID + "/toggle"},
		{http.MethodPost, "/api/v1/api-keys/" + keyID + "/rotate"},
		{http.MethodGet, "/api/v1/api-keys/presets"},
		{http.MethodGet, "/api/v1/audit"},
	}
	for _, tc := range adminTargets {
		r403 := doJSONReq(t, env.srv, tc.method, tc.path, nil, extAuth)
		if r403.Code != http.StatusForbidden {
			t.Fatalf("external token on %s %s expected 403, got %d (%s)", tc.method, tc.path, r403.Code, r403.Body.String())
		}
	}

	// 4. GET list & detail
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/v1/api-keys", nil, nil)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), keyID) {
		t.Fatalf("list keys failed: %d %s", rr.Code, rr.Body.String())
	}
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/v1/api-keys/"+keyID, nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("get key failed: %d %s", rr.Code, rr.Body.String())
	}

	// 5. PUT update
	rr = doJSONReq(t, env.srv, http.MethodPut, "/api/v1/api-keys/"+keyID, map[string]any{
		"name": "ci-reader-renamed",
	}, nil)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "ci-reader-renamed") {
		t.Fatalf("update key failed: %d %s", rr.Code, rr.Body.String())
	}

	// 6. POST toggle (disable -> external API returns 401 -> re-enable -> 200)
	rr = doJSONReq(t, env.srv, http.MethodPost, "/api/v1/api-keys/"+keyID+"/toggle", nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("toggle disable failed: %d %s", rr.Code, rr.Body.String())
	}
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, extAuth)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("disabled token expected 401, got %d", rr.Code)
	}
	rr = doJSONReq(t, env.srv, http.MethodPost, "/api/v1/api-keys/"+keyID+"/toggle", nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("toggle enable failed: %d %s", rr.Code, rr.Body.String())
	}

	// 7. POST rotate (old token 401, new token 200)
	rr = doJSONReq(t, env.srv, http.MethodPost, "/api/v1/api-keys/"+keyID+"/rotate", nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("rotate failed: %d %s", rr.Code, rr.Body.String())
	}
	var rotResp struct {
		RawKey string `json:"rawKey"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &rotResp); err != nil {
		t.Fatalf("decode rotate: %v", err)
	}
	if rrOld := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, extAuth); rrOld.Code != http.StatusUnauthorized {
		t.Fatalf("old rotated token expected 401, got %d", rrOld.Code)
	}
	newAuth := map[string]string{"Authorization": "Bearer " + rotResp.RawKey}
	if rrNew := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, newAuth); rrNew.Code != http.StatusOK {
		t.Fatalf("new rotated token expected 200, got %d (%s)", rrNew.Code, rrNew.Body.String())
	}

	// 8. GET /api/v1/audit (verifies entries logged & no raw token leaked)
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/v1/audit?limit=50", nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("audit status=%d body=%s", rr.Code, rr.Body.String())
	}
	if strings.Contains(rr.Body.String(), rawKey) || strings.Contains(rr.Body.String(), rotResp.RawKey) {
		t.Fatalf("audit response leaked raw token!")
	}
	var auditResp struct {
		Entries []auth.AuditEntry `json:"entries"`
		Count   int               `json:"count"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &auditResp); err != nil {
		t.Fatalf("decode audit: %v", err)
	}
	if auditResp.Count == 0 {
		t.Fatalf("expected non-empty audit log")
	}

	// 9. DELETE /api/v1/api-keys/{id}
	rr = doJSONReq(t, env.srv, http.MethodDelete, "/api/v1/api-keys/"+keyID, nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("delete key failed: %d %s", rr.Code, rr.Body.String())
	}
	if rrDel := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, newAuth); rrDel.Code != http.StatusUnauthorized {
		t.Fatalf("deleted token expected 401, got %d", rrDel.Code)
	}
}

func TestExtApiReadOnlyPermissionsScopeIsolationAndSearch(t *testing.T) {
	env := setupExtTestEnv(t)

	_, roKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "ro-agent",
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
		t.Fatalf("create ro key: %v", err)
	}
	roHdr := map[string]string{"Authorization": "Bearer " + roKey}

	// Missing token and query-param token -> 401
	if rr := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, nil); rr.Code != http.StatusUnauthorized {
		t.Fatalf("missing token expected 401, got %d", rr.Code)
	}
	if rr := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults?token="+roKey, nil, nil); rr.Code != http.StatusUnauthorized {
		t.Fatalf("query token expected 401, got %d", rr.Code)
	}

	// GET /api/ext/v1/vaults: only authorized vault1 returned, rootPath hidden
	rr := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, roHdr)
	if rr.Code != http.StatusOK {
		t.Fatalf("vaults status=%d body=%s", rr.Code, rr.Body.String())
	}
	var vaultsResp struct {
		Vaults []extVaultView `json:"vaults"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &vaultsResp); err != nil {
		t.Fatalf("decode vaults: %v", err)
	}
	if len(vaultsResp.Vaults) != 1 || vaultsResp.Vaults[0].ID != env.vault1ID {
		t.Fatalf("expected only vault1, got %+v", vaultsResp.Vaults)
	}
	if vaultsResp.Vaults[0].RootPath != "" || strings.Contains(rr.Body.String(), env.vault1Root) {
		t.Fatalf("host absolute rootPath must be hidden, body=%s", rr.Body.String())
	}

	// GET /api/ext/v1/vaults/{vaultId}/tree?prefix=public&depth=2
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults/"+env.vault1ID+"/tree?prefix=public&depth=2", nil, roHdr)
	if rr.Code != http.StatusOK {
		t.Fatalf("tree status=%d body=%s", rr.Code, rr.Body.String())
	}
	treeBody := rr.Body.String()
	if !strings.Contains(treeBody, "public/welcome.md") || strings.Contains(treeBody, "private/secret.md") {
		t.Fatalf("tree did not properly filter prefixes: %s", treeBody)
	}

	// GET /api/ext/v1/vaults/{vaultId}/notes/{path...}: returns raw, frontmatter, headings, links (filtered), etag
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults/"+env.vault1ID+"/notes/public/welcome.md", nil, roHdr)
	if rr.Code != http.StatusOK {
		t.Fatalf("get note status=%d body=%s", rr.Code, rr.Body.String())
	}
	if rr.Header().Get("ETag") == "" {
		t.Fatalf("expected ETag header")
	}
	var noteResp struct {
		Raw         string         `json:"raw"`
		Frontmatter map[string]any `json:"frontmatter"`
		Headings    []any          `json:"headings"`
		Outlinks    []struct {
			Resolved string `json:"resolved"`
		} `json:"outlinks"`
		ETag string `json:"etag"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &noteResp); err != nil {
		t.Fatalf("decode note: %v", err)
	}
	if noteResp.ETag == "" || !strings.Contains(noteResp.Raw, "Original details line") || noteResp.Frontmatter["title"] != "Welcome" || len(noteResp.Headings) == 0 {
		t.Fatalf("unexpected note payload: %+v", noteResp)
	}
	for _, l := range noteResp.Outlinks {
		if strings.HasPrefix(l.Resolved, "private/") {
			t.Fatalf("outlink leaked denied path: %+v", l)
		}
	}

	// Unauthorized vault2, denied prefix private/secret.md, protected .obsidian -> 403
	for _, p := range []string{
		"/api/ext/v1/vaults/" + env.vault2ID + "/notes/docs/other.md",
		"/api/ext/v1/vaults/" + env.vault1ID + "/notes/private/secret.md",
		"/api/ext/v1/vaults/" + env.vault1ID + "/notes/.obsidian/app.json",
	} {
		if r403 := doJSONReq(t, env.srv, http.MethodGet, p, nil, roHdr); r403.Code != http.StatusForbidden {
			t.Fatalf("GET %s expected 403, got %d (%s)", p, r403.Code, r403.Body.String())
		}
	}

	// Read-only token attempting writes -> 403
	if rr := doJSONReq(t, env.srv, http.MethodPost, "/api/ext/v1/vaults/"+env.vault1ID+"/notes", map[string]any{"path": "public/new.md", "content": "hi"}, roHdr); rr.Code != http.StatusForbidden {
		t.Fatalf("RO POST expected 403, got %d", rr.Code)
	}
	if rr := doJSONReq(t, env.srv, http.MethodPut, "/api/ext/v1/vaults/"+env.vault1ID+"/notes/public/welcome.md", map[string]any{"content": "x"}, map[string]string{
		"Authorization": "Bearer " + roKey,
		"If-Match":      `"` + noteResp.ETag + `"`,
	}); rr.Code != http.StatusForbidden {
		t.Fatalf("RO PUT expected 403, got %d", rr.Code)
	}
	if rr := doJSONReq(t, env.srv, http.MethodPatch, "/api/ext/v1/vaults/"+env.vault1ID+"/notes/public/welcome.md", map[string]any{"op": "append", "content": "x"}, roHdr); rr.Code != http.StatusForbidden {
		t.Fatalf("RO PATCH expected 403, got %d", rr.Code)
	}
	if rr := doJSONReq(t, env.srv, http.MethodDelete, "/api/ext/v1/vaults/"+env.vault1ID+"/notes/public/welcome.md", nil, roHdr); rr.Code != http.StatusForbidden {
		t.Fatalf("RO DELETE expected 403, got %d", rr.Code)
	}

	// GET search & tags: must NOT leak private/secret.md or secret-tag
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults/"+env.vault1ID+"/search?q=keyword_xyz", nil, roHdr)
	if rr.Code != http.StatusOK || strings.Contains(rr.Body.String(), "secret.md") {
		t.Fatalf("search leaked denied note: %d %s", rr.Code, rr.Body.String())
	}
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults/"+env.vault1ID+"/search?q=guide", nil, roHdr)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "public/sub/guide.md") {
		t.Fatalf("search missed authorized note: %d %s", rr.Code, rr.Body.String())
	}
	rr = doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults/"+env.vault1ID+"/tags", nil, roHdr)
	if rr.Code != http.StatusOK || strings.Contains(rr.Body.String(), "secret-tag") || !strings.Contains(rr.Body.String(), "public-tag") {
		t.Fatalf("tags scope mismatch: %d %s", rr.Code, rr.Body.String())
	}
}

func TestExtApiWriteCRUDIfMatchPatchAndDelete(t *testing.T) {
	env := setupExtTestEnv(t)

	// Maintainer token: has note:write + note:delete, does NOT have note:purge
	_, rwKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "rw-maintainer",
		Preset: auth.PresetVaultMaintainer,
		VaultScopes: []auth.VaultScope{
			{VaultID: env.vault1ID, AllowedPrefixes: []string{"public"}},
		},
	})
	if err != nil {
		t.Fatalf("create rw key: %v", err)
	}
	rwHdr := map[string]string{"Authorization": "Bearer " + rwKey}

	// 1. POST create note (201) + duplicate create rejected (409)
	rr := doJSONReq(t, env.srv, http.MethodPost, "/api/ext/v1/vaults/"+env.vault1ID+"/notes", map[string]any{
		"path":        "public/created.md",
		"content":     "# Title\n\n## Section A\nAlpha body.\n",
		"frontmatter": map[string]any{"author": "bot"},
	}, rwHdr)
	if rr.Code != http.StatusCreated {
		t.Fatalf("POST note status=%d body=%s", rr.Code, rr.Body.String())
	}
	var created struct {
		Path string `json:"path"`
		ETag string `json:"etag"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created: %v", err)
	}
	if created.ETag == "" {
		t.Fatalf("expected non-empty etag on create")
	}

	// Duplicate POST must fail with 409 (no overwrite)
	rrDup := doJSONReq(t, env.srv, http.MethodPost, "/api/ext/v1/vaults/"+env.vault1ID+"/notes", map[string]any{
		"path":    "public/created.md",
		"content": "overwrite attempt",
	}, rwHdr)
	if rrDup.Code != http.StatusConflict {
		t.Fatalf("duplicate POST expected 409, got %d (%s)", rrDup.Code, rrDup.Body.String())
	}

	// 2. PUT If-Match enforcement: missing -> 428, mismatch -> 412, match -> 200
	noteURL := "/api/ext/v1/vaults/" + env.vault1ID + "/notes/public/created.md"
	rr428 := doJSONReq(t, env.srv, http.MethodPut, noteURL, map[string]any{"content": "no if-match"}, rwHdr)
	if rr428.Code != http.StatusPreconditionRequired {
		t.Fatalf("PUT without If-Match expected 428, got %d (%s)", rr428.Code, rr428.Body.String())
	}
	rr412 := doJSONReq(t, env.srv, http.MethodPut, noteURL, map[string]any{"content": "wrong if-match"}, map[string]string{
		"Authorization": "Bearer " + rwKey,
		"If-Match":      `"deadbeef"`,
	})
	if rr412.Code != http.StatusPreconditionFailed {
		t.Fatalf("PUT with wrong If-Match expected 412, got %d (%s)", rr412.Code, rr412.Body.String())
	}
	rrPut := doJSONReq(t, env.srv, http.MethodPut, noteURL, map[string]any{
		"content": "---\nauthor: bot\n---\n# Title\n\n## Section A\nUpdated body.\n",
	}, map[string]string{
		"Authorization": "Bearer " + rwKey,
		"If-Match":      `"` + created.ETag + `"`,
	})
	if rrPut.Code != http.StatusOK {
		t.Fatalf("PUT with valid If-Match expected 200, got %d (%s)", rrPut.Code, rrPut.Body.String())
	}
	var afterPut struct {
		ETag string `json:"etag"`
	}
	_ = json.Unmarshal(rrPut.Body.Bytes(), &afterPut)

	// 3. PATCH: dryRun + all 5 ops (append, prepend, replace_heading, replace_text, merge_frontmatter)
	rrDry := doJSONReq(t, env.srv, http.MethodPatch, noteURL, map[string]any{
		"op":      "append",
		"content": "DRY_RUN_MARKER",
		"dryRun":  true,
	}, rwHdr)
	if rrDry.Code != http.StatusOK || !strings.Contains(rrDry.Body.String(), `"dryRun":true`) {
		t.Fatalf("PATCH dryRun failed: %d %s", rrDry.Code, rrDry.Body.String())
	}
	rawDisk, _ := os.ReadFile(filepath.Join(env.vault1Root, "public", "created.md"))
	if strings.Contains(string(rawDisk), "DRY_RUN_MARKER") {
		t.Fatalf("PATCH dryRun unexpectedly modified disk file")
	}

	patchOps := []map[string]any{
		{"op": "replace_heading", "heading": "## Section A", "content": "Replaced section body."},
		{"op": "append", "content": "\nAppended line."},
		{"op": "prepend", "content": "Prepended intro.\n"},
		{"op": "replace_text", "oldText": "Appended line.", "newText": "Modified line."},
		{"op": "merge_frontmatter", "frontmatter": map[string]any{"reviewed": true}},
	}
	for _, op := range patchOps {
		rrP := doJSONReq(t, env.srv, http.MethodPatch, noteURL, op, rwHdr)
		if rrP.Code != http.StatusOK {
			t.Fatalf("PATCH %v failed: %d %s", op["op"], rrP.Code, rrP.Body.String())
		}
	}
	rawDisk, _ = os.ReadFile(filepath.Join(env.vault1Root, "public", "created.md"))
	text := string(rawDisk)
	for _, want := range []string{"reviewed: true", "Prepended intro.", "Replaced section body.", "Modified line."} {
		if !strings.Contains(text, want) {
			t.Fatalf("expected patched file to contain %q, got:\n%s", want, text)
		}
	}

	// 4. DELETE: permanent=true without note:purge -> 403; default soft-delete -> 200 into .trash/
	rrPurge403 := doJSONReq(t, env.srv, http.MethodDelete, noteURL+"?permanent=true", nil, rwHdr)
	if rrPurge403.Code != http.StatusForbidden {
		t.Fatalf("permanent delete without note:purge expected 403, got %d (%s)", rrPurge403.Code, rrPurge403.Body.String())
	}
	rrDel := doJSONReq(t, env.srv, http.MethodDelete, noteURL, nil, rwHdr)
	if rrDel.Code != http.StatusOK {
		t.Fatalf("soft delete expected 200, got %d (%s)", rrDel.Code, rrDel.Body.String())
	}
	var delResp struct {
		OK        bool   `json:"ok"`
		Permanent bool   `json:"permanent"`
		TrashPath string `json:"trashPath"`
	}
	_ = json.Unmarshal(rrDel.Body.Bytes(), &delResp)
	if !delResp.OK || delResp.Permanent || !strings.HasPrefix(delResp.TrashPath, ".trash/") {
		t.Fatalf("unexpected soft delete response: %+v", delResp)
	}
	if _, err := os.Stat(filepath.Join(env.vault1Root, "public", "created.md")); !os.IsNotExist(err) {
		t.Fatalf("expected original file to be moved to .trash")
	}

	// 5. Permanent delete with note:purge -> 200
	_, purgeKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:   "purge-admin",
		Preset: auth.PresetAdmin,
		VaultScopes: []auth.VaultScope{
			{VaultID: env.vault1ID, AllowedPrefixes: []string{"public"}},
		},
	})
	if err != nil {
		t.Fatalf("create purge key: %v", err)
	}
	purgeHdr := map[string]string{"Authorization": "Bearer " + purgeKey}
	rrCreate2 := doJSONReq(t, env.srv, http.MethodPost, "/api/ext/v1/vaults/"+env.vault1ID+"/notes", map[string]any{
		"path":    "public/to-purge.md",
		"content": "bye",
	}, purgeHdr)
	if rrCreate2.Code != http.StatusCreated {
		t.Fatalf("create to-purge note failed: %d", rrCreate2.Code)
	}
	rrPurge := doJSONReq(t, env.srv, http.MethodDelete, "/api/ext/v1/vaults/"+env.vault1ID+"/notes/public/to-purge.md?permanent=true", nil, purgeHdr)
	if rrPurge.Code != http.StatusOK {
		t.Fatalf("permanent delete with note:purge expected 200, got %d (%s)", rrPurge.Code, rrPurge.Body.String())
	}
}

func TestExtApiRateLimit(t *testing.T) {
	env := setupExtTestEnv(t)

	_, limitedKey, err := env.tokens.Create(auth.CreateKeyRequest{
		Name:           "rl-key",
		Preset:         auth.PresetReadonlyAssistant,
		AllowAllVaults: true,
		RateLimit: auth.RateLimitConfig{
			RequestsPerMinute: 2,
			WritesPerMinute:   1,
		},
	})
	if err != nil {
		t.Fatalf("create rl key: %v", err)
	}
	hdr := map[string]string{"Authorization": "Bearer " + limitedKey}

	for i := 0; i < 2; i++ {
		if rr := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, hdr); rr.Code != http.StatusOK {
			t.Fatalf("req %d expected 200, got %d", i+1, rr.Code)
		}
	}
	rr429 := doJSONReq(t, env.srv, http.MethodGet, "/api/ext/v1/vaults", nil, hdr)
	if rr429.Code != http.StatusTooManyRequests || rr429.Header().Get("Retry-After") == "" {
		t.Fatalf("3rd req expected 429 with Retry-After, got %d (Retry-After=%q)", rr429.Code, rr429.Header().Get("Retry-After"))
	}
}
