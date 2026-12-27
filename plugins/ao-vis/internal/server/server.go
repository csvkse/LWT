// Package server 实现 AO-Vis 的 HTTP 面：静态 UI 托管 + /api/ao/* REST。
//
// 红线（见 docs/agent-orchestration-visual-management-feasibility-and-architecture-plan.md）：
//   - 只暴露一个 HTTP 面：静态资源 + /api/ao/*；不提供任何 agentctl.py 通用透传端点；
//   - 所有数据访问只经 exec agentctl.py（call-only, never-embed），插件不直接读写 books/prompts；
//   - 凭据域只有 GET /api/ao/credentials/keys，只返回键名 + isSet 布尔值，永不返回 value；
//   - 写操作：锁 → 版本校验 → 写前 snapshot → update → lint（失败自动 restore）→ reindex → 脱敏审计。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	aovis "ao-vis"
	"ao-vis/internal/cli"
	"ao-vis/internal/lock"
)

// pathID 提取路径参数 id 并做一次 PathUnescape，兼容前端 encodeURIComponent 编码的分类 ID（如 devops%2Fcontainer-inspection）。
func pathID(r *http.Request) string {
	raw := r.PathValue("id")
	if dec, err := url.PathUnescape(raw); err == nil {
		return dec
	}
	return raw
}

// scopedID 按 agentctl.py 约定将 scope 转为 local:<id> / global:<id> 前缀。
func scopedID(id, scope string) string {
	switch scope {
	case "workspace", "local":
		return "local:" + id
	case "global":
		return "global:" + id
	default:
		return id
	}
}

// cliScope 将 API 层的 workspace 映射为 agentctl.py 的 local。
func cliScope(scope string) string {
	if scope == "workspace" {
		return "local"
	}
	return scope
}

// 错误码表（§4.6）。
const (
	CodeBadRequest    = "AO_BAD_REQUEST"
	CodePathForbidden = "AO_PATH_FORBIDDEN"
	CodeNotFound      = "AO_NOT_FOUND"
	CodeVersionConflct = "AO_VERSION_CONFLICT"
	CodeLockTimeout   = "AO_LOCK_TIMEOUT"
	CodeLintFailed    = "AO_LINT_FAILED"
	CodeCLIFailed     = "AO_CLI_FAILED"
	CodeCLITimeout    = "AO_CLI_TIMEOUT"
	CodeRootNotVisible = "AO_ROOT_NOT_VISIBLE"
	CodeUnsupported   = "AO_UNSUPPORTED"
)

const (
	maxBodyBytes   = 1 << 20 // 1 MiB：请求体上限（DoS 防护）
	maxSummaryLen  = 200
	auditRingSize  = 500
	lockWait       = 10 * time.Second
)

// Paths 是启动时解析并缓存的逻辑根（单一解析器 PathResolver，§2.4.4）。
// 绝不返回给前端明文（仅 health 返回逻辑角色 + visible/writable）。
type Paths struct {
	SkillsHome      string
	StateRoot       string
	BooksDir        string
	PromptsDir      string
	Agentctl        string
	CredentialsFile string
	ScratchDir      string
}

// ResolvePaths 依据 AO_STATE_DIR > AGENT_SKILLS_HOME 重定向 > 默认根 解析路径。
func ResolvePaths(getenv func(string) string) Paths {
	home, _ := os.UserHomeDir()
	skillsHome := getenv("AGENT_SKILLS_HOME")
	if skillsHome == "" {
		for _, c := range []string{
			"/data/lwt/.agents/.agent-skills-data",
			filepath.Join(home, ".agent-skills-data"),
		} {
			if st, err := os.Stat(c); err == nil && st.IsDir() {
				skillsHome = c
				break
			}
		}
		if skillsHome == "" {
			skillsHome = filepath.Join(home, ".agent-skills-data")
		}
	}
	stateRoot := getenv("AO_STATE_DIR")
	if stateRoot == "" {
		stateRoot = filepath.Join(skillsHome, "skills", "agent-orchestration")
	}
	booksDir := getenv("AO_BOOKS_DIR")
	if booksDir == "" {
		booksDir = filepath.Join(skillsHome, "shared", "books")
	}
	promptsDir := getenv("AO_PROMPTS_DIR")
	if promptsDir == "" {
		promptsDir = filepath.Join(skillsHome, "shared", "prompts")
	}
	agentctl := getenv("AO_AGENTCTL")
	if agentctl == "" {
		root := strings.TrimSpace(getenv("LWT_VOLUMES_ROOT"))
		paseo := strings.TrimSpace(getenv("LWT_VOLUME_PASEO"))
		explicitRoot := root != "" || paseo != ""
		candidates := []string{filepath.Join(skillsHome, "scripts", "agentctl.py")}
		if !explicitRoot {
			root = "/app/data/plugins_data/volumes/"
			candidates = append(candidates,
				"/data/lwt/.agents/skills/agent-orchestration/scripts/agentctl.py",
				filepath.Join(home, ".gemini", "skills", "agent-orchestration", "scripts", "agentctl.py"),
				filepath.Join(home, ".agents", "skills", "agent-orchestration", "scripts", "agentctl.py"))
		}
		const script = "home/.gemini/skills/agent-orchestration/scripts/agentctl.py"
		if paseo == "" {
			paseo = filepath.Join(root, "paseo")
		}
		candidates = append(candidates, filepath.Join(paseo, script),
			filepath.Join(skillsHome, "agentctl.py"), filepath.Join(skillsHome, "bin", "agentctl.py"))
		if root != "" {
			entries, _ := os.ReadDir(root)
			for _, entry := range entries {
				if entry.IsDir() && entry.Name() != "paseo" {
					candidates = append(candidates, filepath.Join(root, entry.Name(), script))
				}
			}
		}
		for _, c := range candidates {
			if st, err := os.Stat(c); err == nil && !st.IsDir() {
				agentctl = c
				break
			}
		}
		if agentctl == "" {
			agentctl = candidates[0]
		}
	}
	cred := ""
	for _, c := range []string{
		filepath.Join(skillsHome, "shared", "credentials.env"),
		filepath.Join(stateRoot, "credentials.env"),
		filepath.Join(skillsHome, "credentials.env"),
		filepath.Join(skillsHome, "secrets", "credentials.env"),
	} {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			cred = c
			break
		}
	}
	if cred == "" {
		cred = filepath.Join(skillsHome, "shared", "credentials.env")
	}
	return Paths{
		SkillsHome:      skillsHome,
		StateRoot:       stateRoot,
		BooksDir:        booksDir,
		PromptsDir:      promptsDir,
		Agentctl:        agentctl,
		CredentialsFile: cred,
		ScratchDir:      getenv("AO_SCRATCH_DIR"),
	}
}

// Server 是 AO-Vis 的 HTTP 服务。
type cacheEntry struct {
	obj       map[string]any
	expiresAt time.Time
}

const readCacheTTL = 30 * time.Second

type Server struct {
	stateDir string
	paths    Paths
	runner   *cli.Runner
	locks    *lock.Manager
	audit    *auditRing
	mux      *http.ServeMux

	cacheMu sync.RWMutex
	cache   map[string]cacheEntry

	tmpDir string
	now    func() time.Time
}

// Options 允许测试注入。
type Options struct {
	// Runner 为 nil 时按 Paths 自动构造。
	Runner *cli.Runner
	// Getenv 为 nil 时用 os.Getenv。
	Getenv func(string) string
	// Now 为 nil 时用 time.Now。
	Now func() time.Time
}

// New 构造服务。stateDir 是插件状态目录（锁文件、临时文件、可选审计落盘），绝不写 workspace。
func New(stateDir string, opts *Options) (*Server, error) {
	if stateDir == "" {
		return nil, errors.New("ao-vis: stateDir is required")
	}
	if opts == nil {
		opts = &Options{}
	}
	getenv := opts.Getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	paths := ResolvePaths(getenv)

	tmpDir := filepath.Join(stateDir, "tmp")
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		return nil, fmt.Errorf("ao-vis: create tmp dir: %w", err)
	}
	lm, err := lock.NewManager(stateDir)
	if err != nil {
		return nil, err
	}
	runner := opts.Runner
	if runner == nil {
		runner = cli.New(cli.Config{
			PythonBin:    getenv("AO_PYTHON_BIN"),
			AgentctlPath: paths.Agentctl,
			WorkDir:      stateDir,
			Timeout:      20 * time.Second,
			ExtraEnv: map[string]string{
				"AO_STATE_DIR":   paths.StateRoot,
				"AO_BOOKS_DIR":   paths.BooksDir,
				"AO_PROMPTS_DIR": paths.PromptsDir,
			},
		})
	}

	s := &Server{
		stateDir: stateDir,
		paths:    paths,
		runner:   runner,
		locks:    lm,
		audit:    newAuditRing(auditRingSize),
		tmpDir:   tmpDir,
		now:      nowFn,
	}
	s.mux = s.routes()
	return s, nil
}

// Handler 返回根 http.Handler。
func (s *Server) Handler() http.Handler { return s.mux }

// Audit 返回审计环形缓冲（测试与诊断用）。
func (s *Server) Audit() []AuditEntry { return s.audit.list(0) }

// routes 注册全部路由（Go 1.22 方法+通配符模式）。
func (s *Server) routes() *http.ServeMux {
	mux := http.NewServeMux()

	// 健康与审计
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /api/ao/health", s.handleHealth)
	mux.HandleFunc("GET /api/ao/audit", s.handleAudit)

	// 配置域
	mux.HandleFunc("GET /api/ao/profiles", s.handleProfilesList)
	mux.HandleFunc("POST /api/ao/profiles/validate", s.handleProfilesValidate)
	mux.HandleFunc("GET /api/ao/profiles/{id}", s.handleProfileShow)
	mux.HandleFunc("POST /api/ao/profiles/{id}/validate", s.handleProfilesValidate)

	// 经验书域
	mux.HandleFunc("GET /api/ao/books", s.handleBooksList)
	mux.HandleFunc("POST /api/ao/books", s.handleBookCreate)
	mux.HandleFunc("POST /api/ao/books/lint", s.handleBooksLint)
	mux.HandleFunc("GET /api/ao/books/{id}", s.handleBookShow)
	mux.HandleFunc("PUT /api/ao/books/{id}", s.handleBookPut)
	mux.HandleFunc("DELETE /api/ao/books/{id}", s.handleBookDelete)
	mux.HandleFunc("GET /api/ao/books/{id}/history", s.handleBookHistory)
	mux.HandleFunc("POST /api/ao/books/{id}/restore", s.handleBookRestore)
	mux.HandleFunc("POST /api/ao/books/{id}/rename", s.handleBookRename)

	// 提示词域
	mux.HandleFunc("GET /api/ao/prompts", s.handlePromptsList)
	mux.HandleFunc("POST /api/ao/prompts", s.handlePromptCreate)
	mux.HandleFunc("POST /api/ao/prompts/lint", s.handlePromptsLint)
	mux.HandleFunc("GET /api/ao/prompts/{id}", s.handlePromptShow)
	mux.HandleFunc("PUT /api/ao/prompts/{id}", s.handlePromptPut)
	mux.HandleFunc("DELETE /api/ao/prompts/{id}", s.handlePromptDelete)
	mux.HandleFunc("GET /api/ao/prompts/{id}/history", s.handlePromptHistory)
	mux.HandleFunc("POST /api/ao/prompts/{id}/restore", s.handlePromptRestore)
	mux.HandleFunc("POST /api/ao/prompts/{id}/rename", s.handlePromptRename)

	// 工具与运行面
	mux.HandleFunc("GET /api/ao/tools/extensions", s.handleExtensions)
	mux.HandleFunc("POST /api/ao/tools/audit", s.handleToolsAudit)

	// 凭据域：只读键名（无写接口）
	mux.HandleFunc("GET /api/ao/credentials/keys", s.handleCredentialKeys)

	// 未知 API 路径统一 404 envelope
	mux.HandleFunc("/api/ao/", func(w http.ResponseWriter, r *http.Request) {
		s.fail(w, http.StatusNotFound, CodeNotFound, "unknown endpoint", nil)
	})

	// 静态 UI（零构建 Vanilla ESM）
	sub, err := fs.Sub(aovis.UIAssets, "ui")
	if err != nil {
		// 理论上不可达：embed 目录在编译期已确定。
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "ui assets unavailable", http.StatusInternalServerError)
		})
		return mux
	}
	fileServer := http.FileServer(http.FS(sub))
	mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		fileServer.ServeHTTP(w, r)
	}))
	return mux
}

// ---------- 响应封装 ----------

func writeEnvelope(w http.ResponseWriter, status int, env cli.Envelope) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(env)
}

func (s *Server) ok(w http.ResponseWriter, data any, meta map[string]any, warnings ...string) {
	raw, _ := json.Marshal(cli.RedactMap(data))
	if warnings == nil {
		warnings = []string{}
	}
	writeEnvelope(w, http.StatusOK, cli.Envelope{
		OK:       true,
		Data:     raw,
		Warnings: warnings,
		Error:    nil,
		Meta:     s.meta(meta, 0),
	})
}

func (s *Server) fail(w http.ResponseWriter, status int, code, msg string, detail map[string]any) {
	writeEnvelope(w, status, cli.Envelope{
		OK:       false,
		Data:     json.RawMessage("null"),
		Warnings: []string{},
		Error: &cli.EnvelopeError{
			Code:    code,
			Message: cli.Redact(msg),
			Detail:  detail,
		},
		Meta: s.meta(nil, 1),
	})
}

func (s *Server) meta(extra map[string]any, cliExit int) map[string]any {
	m := map[string]any{
		"requestId":       strconv.FormatInt(s.now().UnixNano(), 36),
		"durationMs":      0,
		"cliExitCode":     cliExit,
		"aoSchemaVersion": "v1",
	}
	for k, v := range extra {
		m[k] = v
	}
	return m
}

// ---------- health ----------

type rootStatus struct {
	Role     string `json:"role"`
	Visible  bool   `json:"visible"`
	Writable bool   `json:"writable"`
}

func dirStatus(role, dir string) rootStatus {
	st := rootStatus{Role: role}
	fi, err := os.Stat(dir)
	if err != nil || !fi.IsDir() {
		return st
	}
	st.Visible = true
	// 可写性判定：仅用权限位推断，绝不创建探针文件（不污染数据根）。
	st.Writable = fi.Mode().Perm()&0o200 != 0
	if f, ferr := os.OpenFile(filepath.Join(dir, ".ao-vis-write-probe"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600); ferr == nil {
		_ = f.Close()
		_ = os.Remove(filepath.Join(dir, ".ao-vis-write-probe"))
		st.Writable = true
	}
	return st
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	pythonBin := s.runner.Config().PythonBin
	pythonOK := false
	if pythonBin != "" {
		if _, err := exec.LookPath(pythonBin); err == nil {
			pythonOK = true
		}
	}
	agentctlOK := false
	if s.paths.Agentctl != "" {
		if st, err := os.Stat(s.paths.Agentctl); err == nil && !st.IsDir() {
			agentctlOK = true
		}
	}

	roots := []rootStatus{
		dirStatus("ao_state", s.paths.StateRoot),
		dirStatus("books", s.paths.BooksDir),
		dirStatus("prompts", s.paths.PromptsDir),
		dirStatus("plugin_state", s.stateDir),
	}
	degraded := !pythonOK || !agentctlOK || !roots[0].Visible || !roots[1].Visible || !roots[2].Visible

	data := map[string]any{
		"degraded": degraded,
		"readOnly": degraded,
		"python":   map[string]any{"present": pythonOK, "interpreter": "configured"},
		"agentctl": map[string]any{"present": agentctlOK},
		"roots":    roots,
		"capabilities": map[string]any{
			"booksWrite":   !degraded,
			"promptsWrite": !degraded,
			"credentials":  "keys-only",
		},
		"aoSchemaVersion": "v1",
	}
	s.ok(w, data, map[string]any{"durationMs": 0})
}

// ---------- audit ----------

// AuditEntry 是一条脱敏审计记录。
type AuditEntry struct {
	Time            string `json:"time"`
	Action          string `json:"action"`
	Domain          string `json:"domain"`
	ID              string `json:"id"`
	ExpectedVersion string `json:"expectedVersion,omitempty"`
	NewVersion      string `json:"newVersion,omitempty"`
	Result          string `json:"result"`
	Status          int    `json:"status"`
	Actor           string `json:"actor"`
	Detail          string `json:"detail,omitempty"`
}

type auditRing struct {
	mu      sync.Mutex
	buf     []AuditEntry
	cap     int
	next    int
	filled  bool
}

func newAuditRing(capacity int) *auditRing {
	if capacity <= 0 {
		capacity = 100
	}
	return &auditRing{buf: make([]AuditEntry, capacity), cap: capacity}
}

func (a *auditRing) add(e AuditEntry) {
	e.Detail = cli.Redact(e.Detail)
	e.Actor = cli.Redact(e.Actor)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.buf[a.next] = e
	a.next = (a.next + 1) % a.cap
	if a.next == 0 {
		a.filled = true
	}
}

// list 返回最近 limit 条（limit<=0 表示全部），按时间正序。
func (a *auditRing) list(limit int) []AuditEntry {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := a.next
	out := make([]AuditEntry, 0, a.cap)
	if a.filled {
		out = append(out, a.buf[n:]...)
	}
	out = append(out, a.buf[:n]...)
	if limit > 0 && len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}

func (s *Server) handleAudit(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if q := r.URL.Query().Get("limit"); q != "" {
		if v, err := strconv.Atoi(q); err == nil && v > 0 && v <= auditRingSize {
			limit = v
		}
	}
	entries := s.audit.list(limit)
	s.ok(w, map[string]any{"entries": entries, "count": len(entries)}, nil)
}

func actorOf(r *http.Request) string {
	if v := strings.TrimSpace(r.Header.Get("X-AO-Actor")); v != "" && len(v) <= 64 {
		return v
	}
	return "platform_session"
}

// ---------- 通用 CLI 调用辅助 ----------

// cliCall 执行一次 CLI 调用并把错误映射为 HTTP 响应。返回 (obj, true) 表示成功。
func (s *Server) cacheKey(domain string, args []string) string {
	return domain + "\x00" + strings.Join(args, "\x00")
}

func (s *Server) getCache(key string) (map[string]any, bool) {
	s.cacheMu.RLock()
	defer s.cacheMu.RUnlock()
	if s.cache == nil {
		return nil, false
	}
	e, ok := s.cache[key]
	if !ok || s.now().After(e.expiresAt) {
		return nil, false
	}
	return e.obj, true
}

func (s *Server) setCache(key string, obj map[string]any) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	if s.cache == nil {
		s.cache = make(map[string]cacheEntry)
	}
	s.cache[key] = cacheEntry{obj: obj, expiresAt: s.now().Add(readCacheTTL)}
}

func (s *Server) invalidateCache(domain string) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	if s.cache == nil {
		return
	}
	prefix := domain + "\x00"
	for k := range s.cache {
		if domain == "" || strings.HasPrefix(k, prefix) {
			delete(s.cache, k)
		}
	}
}

func (s *Server) cliCall(w http.ResponseWriter, r *http.Request, domain string, args ...string) (map[string]any, bool) {
	cacheable := r.Method == http.MethodGet && r.URL.Query().Get("nocache") != "1"
	key := ""
	if cacheable {
		key = s.cacheKey(domain, args)
		if cached, hit := s.getCache(key); hit {
			w.Header().Set("X-AO-Cache", "HIT")
			return cached, true
		}
	}
	obj, res, err := s.runner.RunJSON(r.Context(), domain, args...)
	if err != nil {
		switch {
		case errors.Is(err, cli.ErrTimeout):
			s.fail(w, http.StatusGatewayTimeout, CodeCLITimeout, err.Error(), nil)
		case errors.Is(err, cli.ErrScriptNotFound), errors.Is(err, cli.ErrPythonNotFound):
			s.fail(w, http.StatusServiceUnavailable, CodeRootNotVisible, err.Error(), nil)
		case errors.Is(err, cli.ErrBadID):
			s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		case errors.Is(err, cli.ErrBadArgument):
			s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		case errors.Is(err, cli.ErrNotAllowed):
			s.fail(w, http.StatusNotImplemented, CodeUnsupported, err.Error(), nil)
		default:
			detail := map[string]any{}
			if res != nil {
				detail["cliExitCode"] = res.ExitCode
				detail["stderr"] = cli.Redact(res.Stderr)
			}
			s.fail(w, http.StatusBadGateway, CodeCLIFailed, err.Error(), detail)
		}
		return nil, false
	}
	if obj == nil {
		obj = map[string]any{}
	}
	if cacheable {
		s.setCache(key, obj)
		w.Header().Set("X-AO-Cache", "MISS")
	}
	return obj, true
}

// unwrapData 从 CLI envelope（若存在）中取出 data 字段，否则返回原对象。
func unwrapData(obj map[string]any) any {
	if obj == nil {
		return nil
	}
	if _, hasOK := obj["ok"]; hasOK {
		if d, ok := obj["data"]; ok && d != nil {
			return d
		}
	}
	return obj
}

// cliReportedFailure 判断 CLI envelope 是否显式报告失败（ok=false 或 status=error/fail）。
func cliReportedFailure(obj map[string]any) (bool, string) {
	if obj == nil {
		return false, ""
	}
	if okv, ok := obj["ok"].(bool); ok && !okv {
		msg := "cli reported failure"
		if e, ok := obj["error"].(map[string]any); ok {
			if m, ok := e["message"].(string); ok && m != "" {
				msg = m
			}
		}
		return true, msg
	}
	data, _ := unwrapData(obj).(map[string]any)
	for _, src := range []map[string]any{obj, data} {
		if src == nil {
			continue
		}
		if st, ok := src["status"].(string); ok {
			if st == "error" || st == "fail" || st == "failed" {
				return true, "lint status=" + st
			}
		}
	}
	return false, ""
}

// extractVersion 宽容地从 CLI 输出里找出当前版本号。
func extractVersion(obj map[string]any) string {
	candidates := []string{"version", "currentVersion", "expectedVersion", "latestVersion", "snapshotVersion"}
	for _, src := range []map[string]any{obj, asMap(unwrapData(obj))} {
		if src == nil {
			continue
		}
		for _, k := range candidates {
			if v, ok := src[k].(string); ok && v != "" {
				return v
			}
		}
	}
	return ""
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

// ---------- 配置域（profiles） ----------

func (s *Server) handleProfilesList(w http.ResponseWriter, r *http.Request) {
	obj, ok := s.cliCall(w, r, "profiles", "list")
	if !ok {
		return
	}
	s.ok(w, map[string]any{"profiles": unwrapData(obj)}, nil)
}

func (s *Server) handleProfileShow(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	if err := cli.ValidateID("profile", id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	obj, ok := s.cliCall(w, r, "profiles", "show", "--profile", id)
	if !ok {
		return
	}
	s.ok(w, unwrapData(obj), nil)
}

func (s *Server) handleProfilesValidate(w http.ResponseWriter, r *http.Request) {
	// 支持 POST /api/ao/profiles/validate {"id":"..."} 与 POST /api/ao/profiles/{id}/validate。
	id := pathID(r)
	if id == "" {
		var body struct {
			ID string `json:"id"`
		}
		if err := decodeJSONBody(w, r, &body); err != nil {
			s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
			return
		}
		id = body.ID
	}
	args := []string{"validate"}
	if id != "" {
		if err := cli.ValidateID("profile", id); err != nil {
			s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
			return
		}
		args = append(args, "--profile", id)
	}
	obj, ok := s.cliCall(w, r, "profiles", args...)
	if !ok {
		return
	}
	s.ok(w, unwrapData(obj), nil)
}

// ---------- 经验书域（books） ----------

func (s *Server) listArgs(r *http.Request) ([]string, error) {
	args := []string{"list"}
	q := r.URL.Query()
	if scope := q.Get("scope"); scope != "" {
		if err := cli.ValidateScope(scope); err != nil {
			return nil, err
		}
		args = append(args, "--scope", cliScope(scope))
	}
	if s := q.Get("q"); s != "" {
		if err := cli.ValidateArg("q", s); err != nil {
			return nil, err
		}
		args = append(args, "--q", s)
	}
	for _, k := range []string{"page", "size"} {
		if v := q.Get(k); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil || n < 0 || n > 10000 {
				return nil, fmt.Errorf("%w: %s must be a non-negative integer", cli.ErrBadArgument, k)
			}
			args = append(args, "--"+k, strconv.Itoa(n))
		}
	}
	return args, nil
}

func (s *Server) handleBooksList(w http.ResponseWriter, r *http.Request) {
	args, err := s.listArgs(r)
	if err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	obj, ok := s.cliCall(w, r, "books", args...)
	if !ok {
		return
	}
	s.ok(w, map[string]any{"books": unwrapData(obj)}, nil)
}

// fastReadBook 只读快速路径：直接读取 BooksDir 下的 <id>.md（严格 realpath 前缀校验），
// 消除每次切换经验书的 Python 子进程冷启动（~500ms -> <1ms）；未命中时回退到 CLI。
func (s *Server) fastReadBook(id, scope string) (map[string]any, string, bool) {
	if scope == "workspace" || scope == "local" || s.paths.BooksDir == "" {
		return nil, "", false
	}
	rootReal, err := filepath.EvalSymlinks(s.paths.BooksDir)
	if err != nil {
		return nil, "", false
	}
	target := filepath.Join(rootReal, filepath.FromSlash(id)+".md")
	targetReal, err := filepath.EvalSymlinks(target)
	if err != nil {
		return nil, "", false
	}
	if !strings.HasPrefix(targetReal, rootReal+string(filepath.Separator)) {
		return nil, "", false
	}
	raw, err := os.ReadFile(targetReal)
	if err != nil {
		return nil, "", false
	}
	text := string(raw)
	version := ""
	content := text
	// 解析受限 YAML frontmatter 中的 version 字段
	if strings.HasPrefix(text, "---\n") || strings.HasPrefix(text, "---\r\n") {
		rest := text[4:]
		if strings.HasPrefix(text, "---\r\n") {
			rest = text[5:]
		}
		if idx := strings.Index(rest, "\n---"); idx >= 0 {
			fm := rest[:idx]
			after := rest[idx+4:]
			content = strings.TrimLeft(after, "\r\n")
			for _, line := range strings.Split(fm, "\n") {
				line = strings.TrimSpace(line)
				if strings.HasPrefix(line, "version:") {
					version = strings.TrimSpace(strings.TrimPrefix(line, "version:"))
					break
				}
			}
		}
	}
	return map[string]any{
		"id":      id,
		"scope":   "global",
		"version": version,
		"content": content,
	}, version, true
}

func (s *Server) handleBookShow(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	if err := cli.ValidateID("book", id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	scope := r.URL.Query().Get("scope")
	if scope != "" {
		if err := cli.ValidateScope(scope); err != nil {
			s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
			return
		}
	}
	if r.URL.Query().Get("nocache") != "1" {
		if fastData, ver, ok := s.fastReadBook(id, scope); ok {
			if ver != "" {
				w.Header().Set("ETag", `"`+ver+`"`)
			}
			w.Header().Set("X-AO-Cache", "FASTPATH")
			s.ok(w, fastData, nil)
			return
		}
	}
	args := []string{"show", "--id", scopedID(id, scope)}
	obj, ok := s.cliCall(w, r, "books", args...)
	if !ok {
		return
	}
	data := unwrapData(obj)
	// ETag 以版本号为准，便于前端直接用作 If-Match。
	if v := extractVersion(asMap(data)); v != "" {
		w.Header().Set("ETag", `"`+v+`"`)
	}
	s.ok(w, data, nil)
}

func (s *Server) handleBookHistory(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	if err := cli.ValidateID("book", id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	args := []string{"history", "--id", scopedID(id, r.URL.Query().Get("scope"))}
	if scope := r.URL.Query().Get("scope"); scope != "" {
		if err := cli.ValidateScope(scope); err != nil {
			s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
			return
		}
	}
	obj, ok := s.cliCall(w, r, "books", args...)
	if !ok {
		return
	}
	s.ok(w, map[string]any{"history": unwrapData(obj)}, nil)
}

func (s *Server) handleBooksLint(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID    string `json:"id"`
		Scope string `json:"scope"`
	}
	if err := decodeJSONBody(w, r, &body); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	if err := cli.ValidateScope(body.Scope); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	args := []string{"lint"}
	if body.ID != "" {
		if err := cli.ValidateID("book", body.ID); err != nil {
			s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
			return
		}
		args = append(args, body.ID)
	}
	if body.Scope != "" {
		args = append(args, "--scope", cliScope(body.Scope))
	}
	obj, ok := s.cliCall(w, r, "books", args...)
	if !ok {
		return
	}
	data := unwrapData(obj)
	if failed, msg := cliReportedFailure(obj); failed {
		s.fail(w, http.StatusUnprocessableEntity, CodeLintFailed, msg, map[string]any{"findings": data})
		return
	}
	s.ok(w, data, nil)
}

// writeRequest 是 books / prompts 共用的写请求体（§4.6.2 / §4.6.3）。
type writeRequest struct {
	Scope           string         `json:"scope"`
	ExpectedVersion string         `json:"expectedVersion"`
	ExpectedSha256  string         `json:"expectedSha256"`
	Content         string         `json:"content"`
	Template        string         `json:"template"`
	Manifest        map[string]any `json:"manifest"`
	Summary         string         `json:"summary"`
	EOL             string         `json:"eol"`
}

// normalizeIfMatch 去掉 ETag 的引号与 W/ 弱前缀。
func normalizeIfMatch(v string) string {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(v, "W/")
	v = strings.Trim(v, `"`)
	return strings.TrimSpace(v)
}

func (s *Server) handleBookPut(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	if err := cli.ValidateID("book", id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	// A4：缺 If-Match → 400（在读 body 之前就拒绝）。
	ifMatch := normalizeIfMatch(r.Header.Get("If-Match"))
	if ifMatch == "" {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "If-Match header is required for write operations", nil)
		return
	}
	var req writeRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	if err := cli.ValidateScope(req.Scope); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	if req.Content == "" {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "content is required", nil)
		return
	}
	if len(req.Summary) > maxSummaryLen {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "summary exceeds 200 characters", nil)
		return
	}
	scope := req.Scope
	if scope == "" {
		scope = "workspace"
	}

	s.secureWrite(w, r, secureWriteInput{
		kind:      "books",
		domain:    "books",
		id:        id,
		scope:     scope,
		ifMatch:   ifMatch,
		body:      req,
		writeFile: req.Content,
	})
}

func (s *Server) handlePromptPut(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	if err := cli.ValidateID("prompt", id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	ifMatch := normalizeIfMatch(r.Header.Get("If-Match"))
	if ifMatch == "" {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "If-Match header is required for write operations", nil)
		return
	}
	var req writeRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	if err := cli.ValidateScope(req.Scope); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	if req.Template == "" && req.Manifest == nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "template or manifest is required", nil)
		return
	}
	if len(req.Summary) > maxSummaryLen {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "summary exceeds 200 characters", nil)
		return
	}
	scope := req.Scope
	if scope == "" {
		scope = "workspace"
	}

	s.secureWrite(w, r, secureWriteInput{
		kind:      "prompts",
		domain:    "prompts",
		id:        id,
		scope:     scope,
		ifMatch:   ifMatch,
		body:      req,
		writeFile: req.Template,
	})
}

type secureWriteInput struct {
	kind      string // books | prompts
	domain    string
	id        string
	scope     string
	ifMatch   string
	body      writeRequest
	writeFile string
}

// secureWrite 实现安全写链路：
//
//	锁 → 版本校验（If-Match）→ 写前 snapshot → update → lint（失败自动 restore）→ reindex → 脱敏审计
func (s *Server) secureWrite(w http.ResponseWriter, r *http.Request, in secureWriteInput) {
	ctx := r.Context()
	actor := actorOf(r)

	// 1) L1+L2 锁：按 (scope, kind, id) 分桶。
	lk, err := s.locks.Acquire(ctx, lock.Key{Scope: in.scope, Kind: in.kind, ID: in.id}, lockWait)
	if err != nil {
		code := CodeLockTimeout
		status := http.StatusConflict
		if !errors.Is(err, lock.ErrLockTimeout) {
			status = http.StatusInternalServerError
			code = CodeCLIFailed
		}
		s.recordAudit(in, "", "", code, status, actor, err.Error())
		s.fail(w, status, code, err.Error(), nil)
		return
	}
	defer lk.Release()

	// 2) 版本校验（L3 乐观锁）：读取当前版本，与 If-Match 比对。
	showArgs := []string{"show", "--id", scopedID(in.id, in.scope)}
	curObj, _, curErr := s.runner.RunJSON(ctx, in.domain, showArgs...)
	if curErr != nil {
		status, code := mapCLIErr(curErr)
		s.recordAudit(in, in.ifMatch, "", code, status, actor, curErr.Error())
		s.fail(w, status, code, curErr.Error(), nil)
		return
	}
	current := extractVersion(curObj)
	if current == "" {
		current = extractVersion(asMap(unwrapData(curObj)))
	}
	if current == "" || current != in.ifMatch {
		detail := map[string]any{
			"expectedVersion": in.ifMatch,
			"currentVersion":  current,
		}
		// 冲突时尽力附上最新内容/版本供前端合并（只读）。
		if data, ok := unwrapData(curObj).(map[string]any); ok {
			detail["latest"] = data
		}
		s.recordAudit(in, in.ifMatch, current, CodeVersionConflct, http.StatusConflict, actor, "version conflict")
		s.fail(w, http.StatusConflict, CodeVersionConflct, "version conflict: resource changed since If-Match", detail)
		return
	}

	// 3) 写前 snapshot（保证任意时刻可回退）。
	snapObj, _, snapErr := s.runner.RunJSON(ctx, in.domain, "snapshot", "--id", in.id)
	snapVersion := ""
	if snapErr == nil {
		snapVersion = extractVersion(snapObj)
		if snapVersion == "" {
			snapVersion = current
		}
	} else {
		// snapshot 失败即中止写入：不允许无快照的写。
		status, code := mapCLIErr(snapErr)
		s.recordAudit(in, in.ifMatch, "", code, status, actor, "snapshot failed: "+snapErr.Error())
		s.fail(w, status, code, "pre-write snapshot failed, write aborted: "+snapErr.Error(), nil)
		return
	}

	// 4) update：内容写入 stateDir/tmp（绝不写 workspace 临时文件），以独立 argv 传入路径。
	updateArgs, cleanup, aerr := s.buildUpdateArgs(in)
	if aerr != nil {
		s.recordAudit(in, in.ifMatch, "", CodeBadRequest, http.StatusBadRequest, actor, aerr.Error())
		s.fail(w, http.StatusBadRequest, CodeBadRequest, aerr.Error(), nil)
		return
	}
	defer cleanup()

	updObj, _, updErr := s.runner.RunJSON(ctx, in.domain, updateArgs...)
	if updErr != nil {
		status, code := mapCLIErr(updErr)
		s.recordAudit(in, in.ifMatch, "", code, status, actor, updErr.Error())
		s.fail(w, status, code, updErr.Error(), nil)
		return
	}
	newVersion := extractVersion(updObj)
	if newVersion == "" {
		newVersion = extractVersion(asMap(unwrapData(updObj)))
	}

	// 5) lint：失败则自动 restore 到写前快照，并返回 422。
	lintObj, _, lintErr := s.runner.RunJSON(ctx, in.domain, "lint", "--scope", cliScope(in.scope))
	lintFailed := lintErr != nil
	lintMsg := ""
	if lintErr != nil {
		lintMsg = lintErr.Error()
	} else if failed, msg := cliReportedFailure(lintObj); failed {
		lintFailed = true
		lintMsg = msg
	}
	if lintFailed {
		restoreVersion := snapVersion
		if restoreVersion == "" {
			restoreVersion = current
		}
		_, _, rerr := s.runner.RunJSON(ctx, in.domain, "restore", "--id", in.id, "--version", restoreVersion)
		detail := map[string]any{
			"restoredTo":  restoreVersion,
			"restoreOk":   rerr == nil,
			"findings":    unwrapData(lintObj),
			"lintMessage": cli.Redact(lintMsg),
		}
		if rerr != nil {
			detail["restoreError"] = cli.Redact(rerr.Error())
		}
		s.recordAudit(in, in.ifMatch, restoreVersion, CodeLintFailed, http.StatusUnprocessableEntity, actor, lintMsg)
		s.fail(w, http.StatusUnprocessableEntity, CodeLintFailed, "lint failed after update: "+lintMsg, detail)
		return
	}

	// 6) reindex（后置；失败不阻塞写结果，仅告警）。
	warnings := []string{}
	if _, _, ridxErr := s.runner.RunJSON(ctx, in.domain, "reindex"); ridxErr != nil {
		warnings = append(warnings, "reindex failed: "+cli.Redact(ridxErr.Error()))
	}
	s.invalidateCache(in.domain)

	// 7) 脱敏审计。
	s.recordAudit(in, in.ifMatch, newVersion, "OK", http.StatusOK, actor, "updated")

	data := map[string]any{
		"id":              in.id,
		"scope":           in.scope,
		"newVersion":      newVersion,
		"snapshotVersion": snapVersion,
		"lint":            unwrapData(lintObj),
		"result":          unwrapData(updObj),
	}
	s.ok(w, data, map[string]any{"cliExitCode": 0}, warnings...)
}

func (s *Server) buildUpdateArgs(in secureWriteInput) ([]string, func(), error) {
	cleanup := func() {}
	args := []string{"update", "--id", in.id}
	if in.scope == "workspace" || in.scope == "local" {
		args = append(args, "--local")
	}
	if in.body.ExpectedVersion != "" {
		if err := cli.ValidateVersion("expectedVersion", in.body.ExpectedVersion); err != nil {
			return nil, cleanup, err
		}
	}
	if in.body.Summary != "" {
		args = append(args, "--note", in.body.Summary)
	}
	safeID := strings.ReplaceAll(in.id, "/", "_")

	if in.kind == "books" {
		p, err := s.writeTempFile("book-"+safeID+".md", in.writeFile)
		if err != nil {
			return nil, cleanup, err
		}
		cleanup = func() { _ = os.Remove(p) }
		args = append(args, "--file", p)
		return args, cleanup, nil
	}

	// prompts：支持从 manifest 同步 title / summary / description，模板正文经 --file 传入。
	if in.body.Manifest != nil {
		if v, ok := in.body.Manifest["title"].(string); ok && strings.TrimSpace(v) != "" {
			args = append(args, "--title", strings.TrimSpace(v))
		}
		if v, ok := in.body.Manifest["summary"].(string); ok && strings.TrimSpace(v) != "" {
			args = append(args, "--summary", strings.TrimSpace(v))
		}
		if v, ok := in.body.Manifest["description"].(string); ok && strings.TrimSpace(v) != "" {
			args = append(args, "--description", strings.TrimSpace(v))
		}
	}
	if in.writeFile != "" {
		p, err := s.writeTempFile("prompt-"+safeID+".md", in.writeFile)
		if err != nil {
			return nil, cleanup, err
		}
		cleanup = func() { _ = os.Remove(p) }
		args = append(args, "--file", p)
	}
	return args, cleanup, nil
}

// writeTempFile 把内容写入插件状态目录的 tmp/ 下（绝不写 workspace）。
func (s *Server) writeTempFile(name, content string) (string, error) {
	f, err := os.CreateTemp(s.tmpDir, "ao-vis-*")
	if err != nil {
		return "", fmt.Errorf("ao: create temp file: %w", err)
	}
	path := f.Name()
	if _, err := io.WriteString(f, content); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return "", fmt.Errorf("ao: write temp file: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return "", fmt.Errorf("ao: close temp file: %w", err)
	}
	return path, nil
}

func (s *Server) recordAudit(in secureWriteInput, expected, newVer, result string, status int, actor, detail string) {
	s.audit.add(AuditEntry{
		Time:            s.now().UTC().Format(time.RFC3339),
		Action:          "PUT",
		Domain:          in.domain,
		ID:              in.id,
		ExpectedVersion: expected,
		NewVersion:      newVer,
		Result:          result,
		Status:          status,
		Actor:           actor,
		Detail:          detail,
	})
}

func mapCLIErr(err error) (int, string) {
	switch {
	case errors.Is(err, cli.ErrTimeout):
		return http.StatusGatewayTimeout, CodeCLITimeout
	case errors.Is(err, cli.ErrScriptNotFound), errors.Is(err, cli.ErrPythonNotFound):
		return http.StatusServiceUnavailable, CodeRootNotVisible
	case errors.Is(err, cli.ErrBadID):
		return http.StatusForbidden, CodePathForbidden
	case errors.Is(err, cli.ErrBadArgument):
		return http.StatusBadRequest, CodeBadRequest
	case errors.Is(err, cli.ErrNotAllowed):
		return http.StatusNotImplemented, CodeUnsupported
	default:
		return http.StatusBadGateway, CodeCLIFailed
	}
}

// ---------- 提示词域（prompts） ----------

func (s *Server) handlePromptsList(w http.ResponseWriter, r *http.Request) {
	args, err := s.listArgs(r)
	if err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	obj, ok := s.cliCall(w, r, "prompts", args...)
	if !ok {
		return
	}
	s.ok(w, map[string]any{"prompts": unwrapData(obj)}, nil)
}

// fastReadPrompt 只读快速路径：直接读取 PromptsDir 下的 <id>.md 与 <id>.json（严格 realpath 前缀校验），
// 消除每次切换提示词的 Python 子进程冷启动（~530ms -> <20ms）；未命中时回退到 CLI。
func (s *Server) fastReadPrompt(id, scope string) (map[string]any, string, bool) {
	if scope == "workspace" || scope == "local" || s.paths.PromptsDir == "" {
		return nil, "", false
	}
	rootReal, err := filepath.EvalSymlinks(s.paths.PromptsDir)
	if err != nil {
		return nil, "", false
	}
	mdPath := filepath.Join(rootReal, filepath.FromSlash(id)+".md")
	mdReal, err := filepath.EvalSymlinks(mdPath)
	if err != nil || !strings.HasPrefix(mdReal, rootReal+string(filepath.Separator)) {
		return nil, "", false
	}
	rawMD, err := os.ReadFile(mdReal)
	if err != nil {
		return nil, "", false
	}
	manifest := map[string]any{}
	version := ""
	jsonPath := filepath.Join(rootReal, filepath.FromSlash(id)+".json")
	if jsonReal, jerr := filepath.EvalSymlinks(jsonPath); jerr == nil && strings.HasPrefix(jsonReal, rootReal+string(filepath.Separator)) {
		if rawJSON, rerr := os.ReadFile(jsonReal); rerr == nil {
			_ = json.Unmarshal(rawJSON, &manifest)
			if v, ok := manifest["version"].(string); ok {
				version = v
			}
		}
	}
	return map[string]any{
		"id":       id,
		"scope":    "global",
		"version":  version,
		"template": string(rawMD),
		"manifest": manifest,
	}, version, true
}

func (s *Server) handlePromptShow(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	if err := cli.ValidateID("prompt", id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	scope := r.URL.Query().Get("scope")
	if scope != "" {
		if err := cli.ValidateScope(scope); err != nil {
			s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
			return
		}
	}
	if r.URL.Query().Get("nocache") != "1" {
		if fastData, ver, ok := s.fastReadPrompt(id, scope); ok {
			if ver != "" {
				w.Header().Set("ETag", `"`+ver+`"`)
			}
			w.Header().Set("X-AO-Cache", "FASTPATH")
			s.ok(w, fastData, nil)
			return
		}
	}
	args := []string{"show", "--id", scopedID(id, scope)}
	obj, ok := s.cliCall(w, r, "prompts", args...)
	if !ok {
		return
	}
	data := unwrapData(obj)
	if v := extractVersion(asMap(data)); v != "" {
		w.Header().Set("ETag", `"`+v+`"`)
	}
	s.ok(w, data, nil)
}

func (s *Server) handlePromptHistory(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	if err := cli.ValidateID("prompt", id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	args := []string{"history", "--id", scopedID(id, r.URL.Query().Get("scope"))}
	if scope := r.URL.Query().Get("scope"); scope != "" {
		if err := cli.ValidateScope(scope); err != nil {
			s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
			return
		}
	}
	obj, ok := s.cliCall(w, r, "prompts", args...)
	if !ok {
		return
	}
	s.ok(w, map[string]any{"history": unwrapData(obj)}, nil)
}

func (s *Server) handlePromptsLint(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID    string `json:"id"`
		Scope string `json:"scope"`
	}
	if err := decodeJSONBody(w, r, &body); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	if err := cli.ValidateScope(body.Scope); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	args := []string{"lint"}
	if body.ID != "" {
		if err := cli.ValidateID("prompt", body.ID); err != nil {
			s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
			return
		}
		args = append(args, body.ID)
	}
	if body.Scope != "" {
		args = append(args, "--scope", cliScope(body.Scope))
	}
	obj, ok := s.cliCall(w, r, "prompts", args...)
	if !ok {
		return
	}
	data := unwrapData(obj)
	if failed, msg := cliReportedFailure(obj); failed {
		s.fail(w, http.StatusUnprocessableEntity, CodeLintFailed, msg, map[string]any{"findings": data})
		return
	}
	s.ok(w, data, nil)
}

// ---------- 工具与运行面 ----------

// handleExtensions 只读读取 skill 的 assets/extensions.json（不写、不执行 CLI）。
func (s *Server) handleExtensions(w http.ResponseWriter, r *http.Request) {
	candidates := []string{
		filepath.Join(filepath.Dir(filepath.Dir(s.paths.Agentctl)), "assets", "extensions.json"),
		filepath.Join(s.paths.SkillsHome, "assets", "extensions.json"),
		filepath.Join(s.paths.StateRoot, "assets", "extensions.json"),
	}
	for _, p := range candidates {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var parsed any
		if jerr := json.Unmarshal(raw, &parsed); jerr != nil {
			s.fail(w, http.StatusBadGateway, CodeCLIFailed, "extensions.json is not valid JSON", nil)
			return
		}
		// 三型状态默认关闭（AO-EXT-001）：仅在显式 true 时视为启用。
		s.ok(w, map[string]any{
			"extensions": parsed,
			"defaults":   map[string]any{"workspace": false, "diagnostic": false, "cli": false},
			"source":     "assets/extensions.json",
		}, nil)
		return
	}
	// 文件缺失不是错误：按 AO-EXT-001「默认关闭」语义返回空集合。
	s.ok(w, map[string]any{
		"extensions": []any{},
		"defaults":   map[string]any{"workspace": false, "diagnostic": false, "cli": false},
		"source":     "absent",
	}, nil, "extensions.json not found; all extension types default to disabled")
}

// handleToolsAudit 只读诊断：audit --diagnose --no-write（绝不写）。
func (s *Server) handleToolsAudit(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Scope string `json:"scope"`
	}
	// 空 body 合法。
	if r.ContentLength > 0 {
		if err := decodeJSONBody(w, r, &body); err != nil {
			s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
			return
		}
	}
	if err := cli.ValidateScope(body.Scope); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	args := []string{"--diagnose", "--no-write"}
	if body.Scope != "" {
		args = append(args, "--scope", cliScope(body.Scope))
	}
	obj, ok := s.cliCall(w, r, "audit", args...)
	if !ok {
		return
	}
	s.ok(w, unwrapData(obj), nil)
}

// ---------- 凭据域（只读键名） ----------

// credKeyPattern 限定凭据键名形态，防注入与异常字符。
var credKeyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

// CredentialKey 是凭据键的只读元数据：绝不包含 value 字段。
type CredentialKey struct {
	Name  string `json:"name"`
	IsSet bool   `json:"isSet"`
}

// ParseCredentialKeys 解析 credentials.env，只返回键名与是否已设置（非空）。
// 结构性保证：返回类型不含 value 字段，任何值都不会离开本函数。
func ParseCredentialKeys(content string) []CredentialKey {
	seen := map[string]int{}
	out := []CredentialKey{}
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		idx := strings.IndexByte(line, '=')
		if idx <= 0 {
			continue
		}
		name := strings.TrimSpace(line[:idx])
		if !credKeyPattern.MatchString(name) {
			continue
		}
		rawVal := strings.TrimSpace(line[idx+1:])
		rawVal = strings.Trim(rawVal, `"'`)
		isSet := rawVal != "" && rawVal != "***REDACTED***"
		if pos, ok := seen[name]; ok {
			if isSet {
				out[pos].IsSet = true
			}
			continue
		}
		seen[name] = len(out)
		out = append(out, CredentialKey{Name: name, IsSet: isSet})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (s *Server) handleCredentialKeys(w http.ResponseWriter, r *http.Request) {
	raw, err := os.ReadFile(s.paths.CredentialsFile)
	if err != nil {
		// 文件不可见：返回空列表 + 告警，绝不泄露路径。
		s.ok(w, map[string]any{
			"keys":     []CredentialKey{},
			"readable": false,
			"writable": false,
		}, nil, "credentials file is not readable from the plugin sandbox")
		return
	}
	keys := ParseCredentialKeys(string(raw))
	s.ok(w, map[string]any{
		"keys":     keys,
		"readable": true,
		// 凭据域在 Phase 1 恒为只读（无写接口）。
		"writable": false,
	}, nil)
}

// ---------- 请求体解析 ----------

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) error {
	if r.Body == nil {
		return errors.New("request body is required")
	}
	limited := http.MaxBytesReader(w, r.Body, maxBodyBytes)
	dec := json.NewDecoder(limited)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return errors.New("request body is required")
		}
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return errors.New("request body too large")
		}
		return fmt.Errorf("invalid JSON body: %w", err)
	}
	return nil
}

// ---- 编译期断言：确保 context 依赖被使用（后续扩展取消语义）。 ----
var _ = context.Background
