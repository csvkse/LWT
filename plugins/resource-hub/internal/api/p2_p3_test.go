package api

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/download"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func TestP2AndP3_OpenCC_WebDAV_S3_Aria2_MCP_AndSafeExports(t *testing.T) {
	stateDir := t.TempDir()
	store, err := storage.Open(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	rc := provider.RuntimeContext{
		Layout:                store.Layout(),
		AllowHTTPForTest:      true,
		AllowPrivateIPForTest: true,
	}
	reg := provider.NewRegistry(store, rc)
	if err := reg.LoadAll(); err != nil {
		t.Fatal(err)
	}
	searchSvc := search.NewService(reg, store, rc)
	engine := download.NewEngine(store, reg, rc)
	engine.Start()
	defer engine.Stop()

	srv := NewServer(store, reg, searchSvc, engine, nil)
	srv.SetTestNetworkOverrides(true, true)
	apiTS := httptest.NewServer(srv.Handler())
	defer apiTS.Close()

	// 1. Verify /health reports sqlite backend and version 0.3.2.
	resp, err := http.Get(apiTS.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	var health map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&health)
	_ = resp.Body.Close()
	if health["storageBackend"] != "sqlite" || health["version"] != "0.3.2" {
		t.Fatalf("unexpected health payload: %+v", health)
	}

	// Seed a registered local text file.
	sampleRel := "exports/huangdi.txt"
	sampleAbs := filepath.Join(store.Layout().Root, filepath.FromSlash(sampleRel))
	if err := os.WriteFile(sampleAbs, []byte("黄帝内经素问\n上古天真论第一\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	fileRec, err := store.SaveFile(domain.StoredFile{
		ID:           "file-seed-1",
		Title:        "黄帝内经素问",
		Kind:         "export",
		Filename:     "huangdi.txt",
		RelativePath: sampleRel,
		MIME:         "text/plain; charset=utf-8",
		Encoding:     "utf-8",
		Size:         int64(len("黄帝内经素问\n上古天真论第一\n")),
		SHA256:       "seedsha256",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 2. P2 OpenCC file conversion (s2t) preserves original and writes new export.
	ccResp := mustPostJSON(t, apiTS.URL+"/api/v1/files/"+fileRec.ID+"/convert", map[string]any{"mode": "s2t"})
	if ccResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 from OpenCC convert, got %d", ccResp.StatusCode)
	}
	var ccFile domain.StoredFile
	_ = json.NewDecoder(ccResp.Body).Decode(&ccFile)
	_ = ccResp.Body.Close()
	ccRaw, err := os.ReadFile(filepath.Join(store.Layout().Root, filepath.FromSlash(ccFile.RelativePath)))
	if err != nil || !strings.Contains(string(ccRaw), "黃帝內經") {
		t.Fatalf("expected traditional Chinese export file, err=%v content=%q", err, string(ccRaw))
	}

	// 3. Verify P2/P3 external interfaces are DISABLED by default (403).
	davDisabled := mustPostJSON(t, apiTS.URL+"/api/v1/files/"+fileRec.ID+"/remote-export", map[string]any{"target": "webdav"})
	_ = davDisabled.Body.Close()
	if davDisabled.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when remoteExport is disabled by default, got %d", davDisabled.StatusCode)
	}

	aria2Disabled := mustPostJSON(t, apiTS.URL+"/api/v1/aria2/test", map[string]any{})
	_ = aria2Disabled.Body.Close()
	if aria2Disabled.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when aria2 is disabled by default, got %d", aria2Disabled.StatusCode)
	}

	mcpDisabled := mustPostJSON(t, apiTS.URL+"/api/v1/integrations/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/list",
	})
	_ = mcpDisabled.Body.Close()
	if mcpDisabled.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when MCP is disabled by default, got %d", mcpDisabled.StatusCode)
	}

	// 4. Mock WebDAV, S3, and aria2 servers to verify explicit opt-in behavior.
	var davGotAuth, davGotBody string
	var s3GotAuth string
	remoteTS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/dav/"):
			davGotAuth = r.Header.Get("Authorization")
			b, _ := io.ReadAll(r.Body)
			davGotBody = string(b)
			w.WriteHeader(http.StatusCreated)
		case strings.HasPrefix(r.URL.Path, "/mybucket/"):
			s3GotAuth = r.Header.Get("Authorization")
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/jsonrpc":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"lwt-rh","jsonrpc":"2.0","result":{"version":"1.37.0"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer remoteTS.Close()
	ru, _ := url.Parse(remoteTS.URL)

	t.Setenv("TEST_RH_DAV_USER", "alice")
	t.Setenv("TEST_RH_DAV_PASS", "secret-pass")
	t.Setenv("TEST_RH_S3_AK", "AKIAEXAMPLE")
	t.Setenv("TEST_RH_S3_SK", "SECRETEXAMPLE")

	cfg := store.GetSettings()
	cfg.RemoteExport = domain.RemoteExportSettings{
		Enabled: true,
		WebDAV: domain.WebDAVSettings{
			Endpoint:     remoteTS.URL + "/dav",
			AllowedHosts: []string{ru.Hostname()},
			UsernameRef:  "TEST_RH_DAV_USER",
			PasswordRef:  "TEST_RH_DAV_PASS",
		},
		S3: domain.S3Settings{
			Endpoint:     remoteTS.URL,
			Region:       "us-east-1",
			Bucket:       "mybucket",
			Prefix:       "books",
			AllowedHosts: []string{ru.Hostname()},
			AccessKeyRef: "TEST_RH_S3_AK",
			SecretKeyRef: "TEST_RH_S3_SK",
			PathStyle:    true,
		},
	}
	cfg.Aria2 = domain.Aria2Settings{
		Enabled:       true,
		RPCEndpoint:   remoteTS.URL + "/jsonrpc",
		AllowLoopback: true,
	}
	cfg.Integrations.MCPEnabled = true
	if err := store.SaveSettings(cfg); err != nil {
		t.Fatal(err)
	}

	// WebDAV upload succeeds with Basic auth.
	davOK := mustPostJSON(t, apiTS.URL+"/api/v1/files/"+fileRec.ID+"/remote-export", map[string]any{"target": "webdav"})
	_ = davOK.Body.Close()
	if davOK.StatusCode != http.StatusOK || !strings.HasPrefix(davGotAuth, "Basic ") || !strings.Contains(davGotBody, "黄帝内经素问") {
		t.Fatalf("WebDAV export failed: status=%d auth=%q", davOK.StatusCode, davGotAuth)
	}

	// S3 upload succeeds with AWS4-HMAC-SHA256 signature.
	s3OK := mustPostJSON(t, apiTS.URL+"/api/v1/files/"+fileRec.ID+"/remote-export", map[string]any{"target": "s3"})
	_ = s3OK.Body.Close()
	if s3OK.StatusCode != http.StatusOK || !strings.HasPrefix(s3GotAuth, "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/") {
		t.Fatalf("S3 export failed: status=%d auth=%q", s3OK.StatusCode, s3GotAuth)
	}

	// aria2 health check succeeds.
	a2OK := mustPostJSON(t, apiTS.URL+"/api/v1/aria2/test", map[string]any{})
	var a2Body map[string]any
	_ = json.NewDecoder(a2OK.Body).Decode(&a2Body)
	_ = a2OK.Body.Close()
	if a2OK.StatusCode != http.StatusOK || a2Body["version"] != "1.37.0" {
		t.Fatalf("aria2 test failed: status=%d body=%+v", a2OK.StatusCode, a2Body)
	}

	// 5. P3 Safe Exports (rag-jsonl, tts-segments, catalog-manifest).
	for _, format := range []string{"rag-jsonl", "tts-segments", "catalog-manifest"} {
		expResp := mustPostJSON(t, apiTS.URL+"/api/v1/integrations/export", map[string]any{
			"format":  format,
			"fileIds": []string{fileRec.ID},
		})
		if expResp.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201 for safe export %s, got %d", format, expResp.StatusCode)
		}
		var exported domain.StoredFile
		_ = json.NewDecoder(expResp.Body).Decode(&exported)
		_ = expResp.Body.Close()
		if !strings.HasPrefix(exported.RelativePath, "exports/") {
			t.Fatalf("expected export inside exports/, got %s", exported.RelativePath)
		}
	}

	// 6. P3 MCP JSON-RPC 2.0 read-only tools work and unauthorized write tools are rejected.
	mcpList := mustPostJSON(t, apiTS.URL+"/api/v1/integrations/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/list",
	})
	var listRes map[string]any
	_ = json.NewDecoder(mcpList.Body).Decode(&listRes)
	_ = mcpList.Body.Close()
	if mcpList.StatusCode != http.StatusOK || listRes["result"] == nil {
		t.Fatalf("MCP tools/list failed: %+v", listRes)
	}

	mcpSearch := mustPostJSON(t, apiTS.URL+"/api/v1/integrations/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{"name": "library_search", "arguments": map[string]any{"keyword": "上古天真"}},
	})
	var searchRes map[string]any
	_ = json.NewDecoder(mcpSearch.Body).Decode(&searchRes)
	_ = mcpSearch.Body.Close()
	if mcpSearch.StatusCode != http.StatusOK || searchRes["error"] != nil {
		t.Fatalf("MCP library_search failed: %+v", searchRes)
	}

	mcpWrite := mustPostJSON(t, apiTS.URL+"/api/v1/integrations/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "delete_file", "arguments": map[string]any{"id": fileRec.ID}},
	})
	var writeRes map[string]any
	_ = json.NewDecoder(mcpWrite.Body).Decode(&writeRes)
	_ = mcpWrite.Body.Close()
	if writeRes["error"] == nil {
		t.Fatalf("expected MCP to reject unauthorized write tool, got %+v", writeRes)
	}
}

func mustPostJSON(t *testing.T, targetURL string, body any) *http.Response {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(targetURL, "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	return resp
}
