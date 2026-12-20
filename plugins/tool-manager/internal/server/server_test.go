package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/tool-manager/internal/config"
	"linuxwebtool.local/tool-manager/internal/links"
	"linuxwebtool.local/tool-manager/internal/mise"
)

const testSecret = "test-internal-secret-value"

type testServer struct {
	t      *testing.T
	srv    *httptest.Server
	cfg    config.Config
	server *Server
}

func newTestServer(t *testing.T) *testServer {
	t.Helper()
	root := t.TempDir()
	home := t.TempDir()
	cfg := config.Config{SFRoot: root, Home: home, OS: runtime.GOOS, Arch: runtime.GOARCH, Libc: "glibc"}
	if err := cfg.Init(); err != nil {
		t.Fatalf("init: %v", err)
	}
	linkMgr, err := links.New(cfg)
	if err != nil {
		t.Fatalf("links: %v", err)
	}
	s := &Server{
		Config:    cfg,
		Mise:      mise.New(cfg),
		Links:     linkMgr,
		Secret:    testSecret,
		Version:   "test",
		Listen:    "127.0.0.1:0",
		UI:        []byte("<html>tool-manager</html>"),
		StartedAt: time.Now(),
	}
	hs := httptest.NewServer(s)
	t.Cleanup(hs.Close)
	return &testServer{t: t, srv: hs, cfg: cfg, server: s}
}

func (ts *testServer) request(method, path string, body any, auth bool) *http.Response {
	ts.t.Helper()
	var reader *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			ts.t.Fatalf("marshal: %v", err)
		}
		reader = bytes.NewReader(b)
	} else {
		reader = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, ts.srv.URL+path, reader)
	if err != nil {
		ts.t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if auth {
		req.Header.Set("X-LWT-Internal-Secret", testSecret)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		ts.t.Fatalf("do request: %v", err)
	}
	return resp
}

func decodeBody(t *testing.T, resp *http.Response) map[string]any {
	t.Helper()
	defer resp.Body.Close()
	var out map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	return out
}

func TestHealthNoAuth(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodGet, "/health", nil, false)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health status = %d", resp.StatusCode)
	}
	body := decodeBody(t, resp)
	if body["ok"] != true {
		t.Fatalf("health body = %v", body)
	}
}

func TestAPIAuth(t *testing.T) {
	ts := newTestServer(t)
	if resp := ts.request(http.MethodGet, "/api/overview", nil, false); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no secret status = %d, want 401", resp.StatusCode)
	} else {
		resp.Body.Close()
	}
	req, _ := http.NewRequest(http.MethodGet, ts.srv.URL+"/api/overview", nil)
	req.Header.Set("X-LWT-Internal-Secret", "wrong-secret")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong secret status = %d, want 401", resp.StatusCode)
	}
	resp.Body.Close()
	resp = ts.request(http.MethodGet, "/api/overview", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid secret status = %d, want 200", resp.StatusCode)
	}
	body := decodeBody(t, resp)
	for _, key := range []string{"os", "arch", "libc", "sfRoot", "mise", "links", "disk", "installedTools"} {
		if _, ok := body[key]; !ok {
			t.Fatalf("overview missing %q: %v", key, body)
		}
	}
}

func TestControlPrefixStrip(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodGet, "/_control/api/catalog", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("control prefix status = %d", resp.StatusCode)
	}
	body := decodeBody(t, resp)
	tools, _ := body["tools"].([]any)
	if len(tools) < 14 {
		t.Fatalf("catalog tools = %d, want >= 14", len(tools))
	}
}

func TestCatalogIncludesCuratedTools(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodGet, "/api/catalog", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("catalog status = %d", resp.StatusCode)
	}
	raw := decodeBody(t, resp)
	list, _ := raw["tools"].([]any)
	seen := map[string]bool{}
	for _, item := range list {
		m, _ := item.(map[string]any)
		if id, ok := m["id"].(string); ok {
			seen[id] = true
		}
		if _, ok := m["installed"]; !ok {
			t.Fatalf("catalog item missing installed field: %v", m)
		}
	}
	for _, id := range []string{"gh", "rg", "fd", "fzf", "jq", "yq", "lazygit", "bat", "zoxide", "kubectl", "helm", "uv", "bun", "delta"} {
		if !seen[id] {
			t.Fatalf("catalog missing %q", id)
		}
	}
}

func TestLinksCRUDAndEnvSnippet(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodGet, "/api/links", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list links status = %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = ts.request(http.MethodPost, "/api/links", map[string]any{
		"id": "gh", "toolId": "gh", "name": "GitHub CLI", "mode": "env",
		"envVar": "GH_CONFIG_DIR", "sourceSubdir": "gh/config",
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create link status = %d", resp.StatusCode)
	}
	created := decodeBody(t, resp)
	link, _ := created["link"].(map[string]any)
	if link == nil || link["status"] != links.StatusEnvReady {
		t.Fatalf("created link = %v", created)
	}

	resp = ts.request(http.MethodPost, "/api/links", map[string]any{
		"id": "custom", "mode": "env", "envVar": "MY_DATA_DIR", "sourceSubdir": "custom/config",
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create custom link status = %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = ts.request(http.MethodGet, "/api/env-snippet", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("env snippet status = %d", resp.StatusCode)
	}
	snippet := decodeBody(t, resp)
	content, _ := snippet["content"].(string)
	for _, want := range []string{
		"export GH_CONFIG_DIR=" + "'" + filepath.Join(ts.cfg.SFRoot, "gh", "config") + "'",
		"export MY_DATA_DIR=" + "'" + filepath.Join(ts.cfg.SFRoot, "custom", "config") + "'",
		"MISE_DATA_DIR",
	} {
		if !strings.Contains(content, want) {
			t.Fatalf("env snippet missing %q\n%s", want, content)
		}
	}

	resp = ts.request(http.MethodPost, "/api/links/reconcile", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reconcile status = %d", resp.StatusCode)
	}
	rec := decodeBody(t, resp)
	summary, _ := rec["summary"].(map[string]any)
	if summary["env_ready"] != float64(2) {
		t.Fatalf("summary = %v", summary)
	}

	resp = ts.request(http.MethodDelete, "/api/links/custom", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d", resp.StatusCode)
	}
	resp.Body.Close()
	resp = ts.request(http.MethodDelete, "/api/links/custom", nil, true)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second delete status = %d, want 404", resp.StatusCode)
	}
	resp.Body.Close()
}

func TestLinksValidation(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodPost, "/api/links", map[string]any{
		"id": "bad", "mode": "env", "sourceSubdir": "bad/config",
	}, true)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing envVar status = %d, want 400", resp.StatusCode)
	}
	resp.Body.Close()
	resp = ts.request(http.MethodPost, "/api/links", map[string]any{
		"id": "bad", "mode": "weird", "sourceSubdir": "bad/config",
	}, true)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid mode status = %d, want 400", resp.StatusCode)
	}
	resp.Body.Close()
}

func TestTasksAndToolValidation(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodGet, "/api/tasks", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("tasks status = %d", resp.StatusCode)
	}
	tasksBody := decodeBody(t, resp)
	if _, ok := tasksBody["tasks"]; !ok {
		t.Fatalf("tasks body = %v", tasksBody)
	}

	resp = ts.request(http.MethodGet, "/api/tasks/does-not-exist", nil, true)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown task status = %d, want 404", resp.StatusCode)
	}
	resp.Body.Close()

	resp = ts.request(http.MethodPost, "/api/tools/install", map[string]any{}, true)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("install without spec status = %d, want 400", resp.StatusCode)
	}
	resp.Body.Close()
	resp = ts.request(http.MethodPost, "/api/tools/upgrade", map[string]any{}, true)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("upgrade without spec status = %d, want 400", resp.StatusCode)
	}
	resp.Body.Close()
	resp = ts.request(http.MethodPost, "/api/tools/uninstall", map[string]any{"id": "unknown"}, true)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("uninstall unknown id status = %d, want 400", resp.StatusCode)
	}
	resp.Body.Close()
}

func TestEnvRulePersistenceFile(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodPost, "/api/links", map[string]any{
		"id": "gh", "mode": "env", "envVar": "GH_CONFIG_DIR", "sourceSubdir": "gh/config",
	}, true)
	resp.Body.Close()
	raw, err := os.ReadFile(ts.cfg.LinksFile())
	if err != nil {
		t.Fatalf("read links.json: %v", err)
	}
	var f struct {
		Version int          `json:"version"`
		Rules   []links.Rule `json:"rules"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatalf("decode links.json: %v", err)
	}
	if f.Version != 1 || len(f.Rules) != 1 || f.Rules[0].EnvVar != "GH_CONFIG_DIR" {
		t.Fatalf("persisted = %+v", f)
	}
}

func TestStaticAndNotFound(t *testing.T) {
	ts := newTestServer(t)
	resp := ts.request(http.MethodGet, "/", nil, false)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("root status = %d", resp.StatusCode)
	}
	buf := make([]byte, 64)
	n, _ := resp.Body.Read(buf)
	resp.Body.Close()
	if !strings.Contains(string(buf[:n]), "tool-manager") {
		t.Fatalf("root body = %q", buf[:n])
	}
	resp = ts.request(http.MethodGet, "/api/nope", nil, true)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown api status = %d, want 404", resp.StatusCode)
	}
	resp.Body.Close()
}

func TestDoctorCancelDeleteReconcileAndBunRule(t *testing.T) {
	ts := newTestServer(t)

	// 1. /api/doctor reachable and healthy on empty env
	resp := ts.request(http.MethodGet, "/api/doctor", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("doctor status = %d", resp.StatusCode)
	}
	doc := decodeBody(t, resp)
	if doc["healthy"] != true {
		t.Fatalf("expected healthy doctor report: %+v", doc)
	}

	// 2. bun catalog rule uses BUN_INSTALL env mode instead of symlinking ~/.bunfig.toml to a dir
	resp = ts.request(http.MethodGet, "/api/catalog", nil, true)
	cat := decodeBody(t, resp)
	foundBun := false
	for _, raw := range cat["tools"].([]any) {
		m := raw.(map[string]any)
		if m["id"] == "bun" {
			foundBun = true
			rule := m["defaultConfigRule"].(map[string]any)
			if rule["mode"] != "env" || rule["envVar"] != "BUN_INSTALL" {
				t.Fatalf("unexpected bun rule: %+v", rule)
			}
		}
	}
	if !foundBun {
		t.Fatal("bun missing from catalog")
	}

	// 3. DELETE /api/links/{id} auto-reconciles env.sh
	resp = ts.request(http.MethodPost, "/api/links", map[string]any{
		"id": "tmprule", "mode": "env", "envVar": "TMP_TOOL_DIR", "sourceSubdir": "tmp/config",
	}, true)
	resp.Body.Close()
	if raw, _ := os.ReadFile(ts.cfg.EnvShPath()); !strings.Contains(string(raw), "TMP_TOOL_DIR") {
		t.Fatalf("expected TMP_TOOL_DIR in env.sh: %s", raw)
	}
	resp = ts.request(http.MethodDelete, "/api/links/tmprule", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete tmprule status = %d", resp.StatusCode)
	}
	resp.Body.Close()
	if raw, _ := os.ReadFile(ts.cfg.EnvShPath()); strings.Contains(string(raw), "TMP_TOOL_DIR") {
		t.Fatalf("expected TMP_TOOL_DIR removed from env.sh after delete: %s", raw)
	}

	// 4. POST /api/tasks/{id}/cancel returns 409 for unknown task
	resp = ts.request(http.MethodPost, "/api/tasks/missing/cancel", nil, true)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("cancel missing status = %d, want 409", resp.StatusCode)
	}
	resp.Body.Close()
}
