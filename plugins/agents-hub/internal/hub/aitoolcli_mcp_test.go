package hub

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/agents-hub/internal/mcp"
	"linuxwebtool.local/agents-hub/internal/store"
)

func TestBuildAitoolMCPImportPayloadStripsSecrets(t *testing.T) {
	payload, err := buildAitoolMCPImportPayload(map[string]mcp.Server{
		"docs-rag": {
			ID:        "docs-rag",
			Transport: "http",
			URL:       "https://mcp.example.com/sse",
			Headers:   map[string]string{"Authorization": "Bearer secret-token"},
		},
		"local-tool": {
			ID:        "local-tool",
			Transport: "stdio",
			Command:   "npx",
			Args:      []string{"-y", "@example/tool"},
			Env:       map[string]string{"API_KEY": "sk-secret"},
		},
	})
	if err != nil {
		t.Fatalf("buildAitoolMCPImportPayload: %v", err)
	}
	text := string(payload)
	if strings.Contains(text, "secret-token") || strings.Contains(text, "sk-secret") || strings.Contains(text, "headers") || strings.Contains(text, "env") {
		t.Fatalf("payload must not contain secrets/headers/env: %s", text)
	}
	if !strings.Contains(text, `"docs-rag"`) || !strings.Contains(text, `"local-tool"`) {
		t.Fatalf("missing servers in payload: %s", text)
	}
}

func TestSyncAitoolServiceMCPPreviewApplyAndConflict(t *testing.T) {
	var previewCalls, applyCalls int
	var gotIfMatch string
	conflictMode := false

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		sum := sha256.Sum256(body)
		digest := hex.EncodeToString(sum[:])
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/mcp/import/preview":
			previewCalls++
			change := "add"
			if conflictMode {
				change = "conflict"
			}
			_ = json.NewEncoder(w).Encode(aitoolMCPImportPreview{
				Digest:  digest,
				Items:   []aitoolMCPImportItem{{ID: "demo", Transport: "stdio", Destination: "npx", Change: change}},
				Applied: false,
			})
		case "/api/mcp/import/apply":
			applyCalls++
			gotIfMatch = r.Header.Get("If-Match")
			if gotIfMatch != `"`+digest+`"` {
				http.Error(w, "digest mismatch", http.StatusPreconditionFailed)
				return
			}
			_ = json.NewEncoder(w).Encode(aitoolMCPImportPreview{
				Digest:  digest,
				Items:   []aitoolMCPImportItem{{ID: "demo", Transport: "stdio", Destination: "npx", Change: "add"}},
				Applied: true,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	dir := t.TempDir()
	st, err := mcp.OpenStore(filepath.Join(dir, "mcp"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	if _, err := st.SaveServer(mcp.Server{ID: "demo", Transport: "stdio", Command: "npx", Args: []string{"-y", "@example/demo"}}); err != nil {
		t.Fatalf("SaveServer: %v", err)
	}
	cat, _ := st.Load()
	cat.Bindings = map[string][]string{"demo": {aitoolServiceMCPAgentID}}
	if err := st.SaveCatalog(cat); err != nil {
		t.Fatalf("SaveCatalog: %v", err)
	}

	s := &Server{}
	cfg := store.Settings{AitoolEndpoint: ts.URL}
	target := mcp.AgentTarget{ID: aitoolServiceMCPAgentID, Name: "AITool ServiceHost", ConfigPath: ts.URL + "/api/mcp/import", Format: aitoolMCPPluginFormat}

	// Normal preview -> apply flow
	res := s.syncAitoolServiceMCP(context.Background(), cfg, st, target, map[string]bool{aitoolServiceMCPAgentID: true}, false)
	if res.Status != "updated" || previewCalls != 1 || applyCalls != 1 {
		t.Fatalf("unexpected sync result: %+v (preview=%d apply=%d)", res, previewCalls, applyCalls)
	}
	if gotIfMatch == "" {
		t.Fatalf("expected If-Match header on apply")
	}

	// Conflict aborts without calling apply
	conflictMode = true
	res = s.syncAitoolServiceMCP(context.Background(), cfg, st, target, map[string]bool{aitoolServiceMCPAgentID: true}, false)
	if res.Status != "error" || !strings.Contains(res.Error, "mcp_import_conflict") || applyCalls != 1 {
		t.Fatalf("expected conflict error without apply, got: %+v (apply=%d)", res, applyCalls)
	}
}
