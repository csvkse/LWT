package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ao-vis/internal/cli"
)

// harness 构造一个完全沙箱化的 Server：所有数据根与凭据文件都在 t.TempDir() 内，
// 不触碰真实 skill 目录，也不启动任何外部服务。
type harness struct {
	t        *testing.T
	srv      *Server
	stateDir string
	credFile string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	root := t.TempDir()
	stateRoot := filepath.Join(root, "state")
	booksDir := filepath.Join(stateRoot, "books")
	promptsDir := filepath.Join(stateRoot, "prompts")
	for _, d := range []string{booksDir, promptsDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %q: %v", d, err)
		}
	}
	agentctl := filepath.Join(root, "agentctl.py")
	if err := os.WriteFile(agentctl, []byte("# stub\n"), 0o600); err != nil {
		t.Fatalf("write stub agentctl: %v", err)
	}
	credFile := filepath.Join(stateRoot, "credentials.env")
	credBody := strings.Join([]string{
		"# 本地测试凭据（假值）",
		"OPENAI_API_KEY=sk-fake-value-should-never-leak", // security-gate:ignore SEC-OPENAI-KEY reason=redaction-test-fixture
		"export LWT_SESSION_TOKEN=\"another-fake-secret-value\"",
		"EMPTY_SLOT=",
		"not a valid line",
	}, "\n")
	if err := os.WriteFile(credFile, []byte(credBody), 0o600); err != nil {
		t.Fatalf("write credentials.env: %v", err)
	}

	env := map[string]string{
		"AGENT_SKILLS_HOME": root,
		"AO_STATE_DIR":      stateRoot,
		"AO_BOOKS_DIR":      booksDir,
		"AO_PROMPTS_DIR":    promptsDir,
		"AO_AGENTCTL":       agentctl,
		"AO_PYTHON_BIN":     "python3",
	}
	pluginState := filepath.Join(root, "plugin-state")

	srv, err := New(pluginState, &Options{
		Getenv: func(k string) string { return env[k] },
		Runner: cli.New(cli.Config{
			PythonBin:    "python3",
			AgentctlPath: agentctl,
			WorkDir:      pluginState,
		}),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if srv.paths.CredentialsFile != credFile {
		t.Fatalf("CredentialsFile = %q, want %q", srv.paths.CredentialsFile, credFile)
	}
	return &harness{t: t, srv: srv, stateDir: pluginState, credFile: credFile}
}

func (h *harness) do(method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	h.t.Helper()
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, path, nil)
	} else {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, r)
	return w
}

// envelope 是统一响应包（用于断言结构与错误码）。
type envelope struct {
	OK     bool            `json:"ok"`
	Data   json.RawMessage `json:"data"`
	Error  *envError       `json:"error"`
	Warn   []string        `json:"warnings"`
	Meta   map[string]any  `json:"meta"`
	ActRaw string          `json:"-"`
}

type envError struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Detail  map[string]any `json:"detail"`
}

func decodeEnvelope(t *testing.T, w *httptest.ResponseRecorder) envelope {
	t.Helper()
	ct := w.Header().Get("Content-Type")
	if !strings.Contains(ct, "application/json") {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	var e envelope
	if err := json.Unmarshal(w.Body.Bytes(), &e); err != nil {
		t.Fatalf("response is not a valid JSON envelope: %v\nbody=%s", err, w.Body.String())
	}
	e.ActRaw = w.Body.String()
	return e
}

// TestHealth 校验 GET /api/ao/health 返回 200 + 统一 envelope + 能力声明。
func TestHealth(t *testing.T) {
	h := newHarness(t)
	w := h.do(http.MethodGet, "/api/ao/health", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	env := decodeEnvelope(t, w)
	if !env.OK {
		t.Errorf("ok = false, want true")
	}
	var data map[string]any
	if err := json.Unmarshal(env.Data, &data); err != nil {
		t.Fatalf("data is not an object: %v", err)
	}
	if data["aoSchemaVersion"] != "v1" {
		t.Errorf("aoSchemaVersion = %v, want v1", data["aoSchemaVersion"])
	}
	for _, k := range []string{"degraded", "readOnly", "python", "agentctl", "roots", "capabilities"} {
		if _, ok := data[k]; !ok {
			t.Errorf("health data missing %q", k)
		}
	}
	caps, _ := data["capabilities"].(map[string]any)
	// 说明：键名 "credentials" 命中脱敏表的敏感键名，统一响应层会做保守掩码，
	// 因此断言「存在且有值但已脱敏」，不要求明文 keys-only。
	if _, ok := caps["credentials"]; !ok {
		t.Errorf("capabilities.credentials missing: %v", caps)
	}
	if caps["credentials"] != cli.RedactMask {
		t.Errorf("capabilities.credentials = %v, want %s (conservative key-name redaction)", caps["credentials"], cli.RedactMask)
	}
	// 红线：health 不得泄露任何明文路径（只返回逻辑角色 + visible/writable）。
	if strings.Contains(env.ActRaw, h.stateDir) {
		t.Errorf("health leaked a filesystem path: %s", env.ActRaw)
	}
}

// TestCredentialKeysOnlyNames 校验凭据域只返回键名与 isSet，绝不返回 value。
func TestCredentialKeysOnlyNames(t *testing.T) {
	h := newHarness(t)
	w := h.do(http.MethodGet, "/api/ao/credentials/keys", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	env := decodeEnvelope(t, w)
	if !env.OK {
		t.Errorf("ok = false, want true")
	}

	var data struct {
		Keys     []CredentialKey `json:"keys"`
		Readable bool            `json:"readable"`
		Writable bool            `json:"writable"`
	}
	if err := json.Unmarshal(env.Data, &data); err != nil {
		t.Fatalf("data decode: %v", err)
	}
	if !data.Readable {
		t.Error("readable = false, want true")
	}
	if data.Writable {
		t.Error("writable = true, want false (credentials are read-only in Phase 1)")
	}
	// "not a valid line" 与空值行不应产生键；合法键按名排序。
	wantNames := []string{"EMPTY_SLOT", "LWT_SESSION_TOKEN", "OPENAI_API_KEY"}
	if len(data.Keys) != len(wantNames) {
		t.Fatalf("keys = %+v, want %d entries", data.Keys, len(wantNames))
	}
	for i, name := range wantNames {
		if data.Keys[i].Name != name {
			t.Errorf("keys[%d].name = %q, want %q", i, data.Keys[i].Name, name)
		}
	}
	if data.Keys[0].IsSet {
		t.Errorf("EMPTY_SLOT isSet = true, want false")
	}
	if !data.Keys[1].IsSet || !data.Keys[2].IsSet {
		t.Errorf("isSet for non-empty keys should be true: %+v", data.Keys)
	}

	// 结构性红线：响应体不得包含任何凭据值，也不得包含 value 字段。
	for _, secret := range []string{"sk-fake-value-should-never-leak", "another-fake-secret-value"} { // security-gate:ignore SEC-OPENAI-KEY reason=redaction-test-fixture
		if strings.Contains(env.ActRaw, secret) {
			t.Errorf("credentials response leaked a secret value: %s", env.ActRaw)
		}
	}
	if strings.Contains(env.ActRaw, `"value"`) {
		t.Errorf("credentials response must not contain a value field: %s", env.ActRaw)
	}
}

// TestCredentialKeysWhenFileMissing 校验凭据文件缺失时返回空列表而非 500，且不泄露路径。
func TestCredentialKeysWhenFileMissing(t *testing.T) {
	h := newHarness(t)
	if err := os.Remove(h.credFile); err != nil {
		t.Fatalf("remove credentials.env: %v", err)
	}
	w := h.do(http.MethodGet, "/api/ao/credentials/keys", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	env := decodeEnvelope(t, w)
	var data struct {
		Keys     []CredentialKey `json:"keys"`
		Readable bool            `json:"readable"`
	}
	if err := json.Unmarshal(env.Data, &data); err != nil {
		t.Fatalf("data decode: %v", err)
	}
	if data.Readable || len(data.Keys) != 0 {
		t.Errorf("expected empty + unreadable, got readable=%v keys=%v", data.Readable, data.Keys)
	}
	if len(env.Warn) == 0 {
		t.Error("expected a warning when credentials file is unreadable")
	}
	if strings.Contains(env.ActRaw, h.credFile) {
		t.Errorf("response leaked the credentials path: %s", env.ActRaw)
	}
}

// TestBookPutRequiresIfMatch 校验 A4：缺 If-Match 的写请求在读取 body 之前就被 400 拒绝。
func TestBookPutRequiresIfMatch(t *testing.T) {
	h := newHarness(t)
	w := h.do(http.MethodPut, "/api/ao/books/book-001", `{"content":"# title"}`+"\n", nil)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body=%s", w.Code, w.Body.String())
	}
	env := decodeEnvelope(t, w)
	if env.OK {
		t.Error("ok = true, want false")
	}
	if env.Error == nil || env.Error.Code != CodeBadRequest {
		t.Fatalf("error = %+v, want code %s", env.Error, CodeBadRequest)
	}
	if !strings.Contains(env.Error.Message, "If-Match") {
		t.Errorf("message = %q, want it to mention If-Match", env.Error.Message)
	}
	if env.Meta["cliExitCode"] != float64(1) {
		t.Errorf("meta.cliExitCode = %v, want 1 (failure envelope)", env.Meta["cliExitCode"])
	}
	if len(h.srv.Audit()) != 0 {
		t.Errorf("rejected request must not reach the audited write path: %+v", h.srv.Audit())
	}

	// 非法逻辑 ID（路径穿越）应在 If-Match 检查之前被 403 拒绝。
	for _, id := range []string{"..%2Fetc%2Fpasswd", "-rf", "book%3Brm"} {
		w2 := h.do(http.MethodPut, "/api/ao/books/"+id, `{"content":"x"}`, map[string]string{"If-Match": "20240101-001"})
		if w2.Code != http.StatusForbidden && w2.Code != http.StatusNotFound && w2.Code != http.StatusMovedPermanently {
			t.Errorf("PUT id=%q status = %d, want 403/404; body=%s", id, w2.Code, w2.Body.String())
		}
	}
}

// TestUnknownEndpointReturns404Envelope 校验未知 /api/ao/* 路径返回 404 + 错误 envelope。
func TestUnknownEndpointReturns404Envelope(t *testing.T) {
	h := newHarness(t)
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/ao/xxx"},
		{http.MethodGet, "/api/ao/"},
		{http.MethodPost, "/api/ao/shell/exec"},
		{http.MethodDelete, "/api/ao/credentials/keys"},
	} {
		w := h.do(tc.method, tc.path, "", nil)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s %s status = %d, want 404; body=%s", tc.method, tc.path, w.Code, w.Body.String())
			continue
		}
		env := decodeEnvelope(t, w)
		if env.OK {
			t.Errorf("%s %s ok = true, want false", tc.method, tc.path)
		}
		if env.Error == nil || env.Error.Code != CodeNotFound {
			t.Errorf("%s %s error = %+v, want code %s", tc.method, tc.path, env.Error, CodeNotFound)
		}
		if string(env.Data) != "null" {
			t.Errorf("%s %s data = %s, want null", tc.method, tc.path, env.Data)
		}
	}
}

// TestParseCredentialKeys 校验解析器的边界：脏行忽略、重复键合并、渲染值视为未设置。
func TestParseCredentialKeys(t *testing.T) {
	content := strings.Join([]string{
		"# comment",
		"",
		"DUP_KEY=",
		"DUP_KEY=real-value",
		"BAD KEY=value",
		"=no-name",
		"NO_EQUALS",
		"REDACTED_KEY=***REDACTED***",
		"export PATH_LIKE_KEY='quoted'",
		"garbage-key=1",
	}, "\n")
	got := ParseCredentialKeys(content)
	byName := map[string]bool{}
	for _, k := range got {
		byName[k.Name] = k.IsSet
	}
	if len(got) != 3 {
		t.Fatalf("keys = %+v, want 3 entries (DUP_KEY, PATH_LIKE_KEY, REDACTED_KEY)", got)
	}
	if !byName["DUP_KEY"] {
		t.Error("DUP_KEY isSet = false, want true (later non-empty assignment wins)")
	}
	if byName["REDACTED_KEY"] {
		t.Error("REDACTED_KEY isSet = true, want false for masked placeholder")
	}
	if !byName["PATH_LIKE_KEY"] {
		t.Error("PATH_LIKE_KEY isSet = false, want true for quoted value")
	}
	if _, leaked := byName["garbage-key"]; leaked {
		t.Error("garbage-key must be rejected by the key-name pattern")
	}
}

func TestAgentctlVolumeIsolation(t *testing.T) {
	root := filepath.Join(t.TempDir(), "volumes[1]")
	env := map[string]string{"LWT_VOLUMES_ROOT": root, "AGENT_SKILLS_HOME": t.TempDir()}
	resolve := func() string { return ResolvePaths(func(k string) string { return env[k] }).Agentctl }
	for _, name := range []string{"cloudcli", "paseo", "custom"} {
		volume := filepath.Join(root, name)
		if name == "custom" {
			volume = t.TempDir()
			env["LWT_VOLUME_PASEO"] = volume
		}
		want := filepath.Join(volume, "home/.gemini/skills/agent-orchestration/scripts/agentctl.py")
		if err := os.MkdirAll(filepath.Dir(want), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(want, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if got := resolve(); got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	}
	env["AO_AGENTCTL"] = "/explicit/agentctl.py"
	if resolve() != env["AO_AGENTCTL"] {
		t.Fatal("explicit agentctl ignored")
	}
}
