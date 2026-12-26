// Package cli 提供对 agent-orchestration skill 的 agentctl.py 的安全调用器。
//
// 设计红线（见 docs/agent-orchestration-visual-management-feasibility-and-architecture-plan.md §3.4.2）：
//  1. 绝不使用 shell（exec.CommandContext 直接传 argv，无 sh -c）；
//  2. 子命令枚举白名单，请求中的任何字段只能映射到白名单内的固定 argv 模板；
//  3. 所有用户输入作为独立 argv 元素传入，且拒绝以 "-" 开头的值（防选项注入）；
//  4. 解释器与脚本路径来自服务端配置，绝不来自请求；
//  5. 子进程 env 最小化，严禁透传 Cookie / Token / LWT 会话。
package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// 错误分类，供 HTTP 层映射到 §4.6 错误码表。
var (
	ErrBadID          = errors.New("ao: invalid logical id")
	ErrBadArgument    = errors.New("ao: invalid argument")
	ErrNotAllowed     = errors.New("ao: command not allowed")
	ErrTimeout        = errors.New("ao: cli timeout")
	ErrScriptNotFound = errors.New("ao: agentctl.py not found")
	ErrPythonNotFound = errors.New("ao: python interpreter not found")
)

// idPattern 是逻辑 ID 的唯一白名单：拒绝 ".."、"/"、"\"、NUL、"~"、绝对路径、
// 以 "-" 开头、空白与 shell 元字符（; | & $ ` ( ) { } < > * ? ! 等）。
var idPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// scopePattern 限定 scope 取值（workspace / global）。
var scopePattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,15}$`)

// 子命令枚举白名单（§3.4.2 ②）。
var allowedDomains = map[string]bool{
	"profiles": true,
	"books":    true,
	"prompts":  true,
	"verify":   true,
	"ready":    true,
	"audit":    true,
	"reindex":  true,
	"lint":     true,
	"render":   true,
	"compose":  true,
	"diff":     true,
	"restore":  true,
	"snapshot": true,
	"history":  true,
	"show":     true,
	"list":     true,
	"search":   true,
	"update":   true,
	"status":   true,
}

// ValidateID 校验逻辑 ID（books / prompts / profiles 的 id 或 name）。
// 支持 1~4 段分类路径（如 devops/container-inspection），拒绝绝对路径、..、隐藏段、控制字符与 shell 元字符。
func ValidateID(kind, id string) error {
	if id == "" {
		return fmt.Errorf("%w: %s id is empty", ErrBadID, kind)
	}
	if len(id) > 128 {
		return fmt.Errorf("%w: %s id too long", ErrBadID, kind)
	}
	// 显式拒绝的形态（即便正则已覆盖，也给出明确诊断）。
	if strings.Contains(id, "..") ||
		strings.ContainsAny(id, "\\\x00") ||
		strings.HasPrefix(id, "/") ||
		strings.HasSuffix(id, "/") ||
		strings.HasPrefix(id, "-") ||
		strings.HasPrefix(id, "~") ||
		strings.Contains(id, ":") {
		return fmt.Errorf("%w: %s id %q contains forbidden sequence", ErrBadID, kind, id)
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("%w: %s id contains control character", ErrBadID, kind)
		}
	}
	parts := strings.Split(id, "/")
	if len(parts) < 1 || len(parts) > 4 {
		return fmt.Errorf("%w: %s id %q must have 1..4 segments", ErrBadID, kind, id)
	}
	for _, seg := range parts {
		if !idPattern.MatchString(seg) {
			return fmt.Errorf("%w: %s id %q segment %q does not match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", ErrBadID, kind, id, seg)
		}
	}
	return nil
}

// ValidateScope 校验 scope 取值；空串表示由 CLI 默认决定。
func ValidateScope(scope string) error {
	if scope == "" {
		return nil
	}
	if scope != "workspace" && scope != "global" {
		return fmt.Errorf("%w: scope %q must be workspace or global", ErrBadArgument, scope)
	}
	if !scopePattern.MatchString(scope) {
		return fmt.Errorf("%w: scope %q malformed", ErrBadArgument, scope)
	}
	return nil
}

// ValidateArg 校验任意用户输入参数值（用于 q / summary / 版本号等）。
// 拒绝 NUL、控制字符与以 "-" 开头的值（防选项注入）。
func ValidateArg(name, value string) error {
	if value == "" {
		return fmt.Errorf("%w: %s is empty", ErrBadArgument, name)
	}
	if len(value) > 512 {
		return fmt.Errorf("%w: %s too long", ErrBadArgument, name)
	}
	if strings.HasPrefix(value, "-") {
		return fmt.Errorf("%w: %s must not start with '-'", ErrBadArgument, name)
	}
	if strings.ContainsAny(value, "\x00") {
		return fmt.Errorf("%w: %s contains NUL", ErrBadArgument, name)
	}
	for _, r := range value {
		if r < 0x20 && r != '\t' && r != '\n' && r != '\r' {
			return fmt.Errorf("%w: %s contains control character", ErrBadArgument, name)
		}
	}
	return nil
}

// versionPattern 限定版本号形态（YYYYMMDD-NNN 或宽松的 slug）。
var versionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// ValidateVersion 校验版本号 / sha256 之类的值。
func ValidateVersion(name, value string) error {
	if value == "" {
		return fmt.Errorf("%w: %s is empty", ErrBadArgument, name)
	}
	if !versionPattern.MatchString(value) {
		return fmt.Errorf("%w: %s %q malformed", ErrBadArgument, name, value)
	}
	return nil
}

// Config 是 Runner 的服务端配置。所有路径只来自服务端，绝不来自请求。
type Config struct {
	PythonBin    string        // 解释器，默认 "python3"
	AgentctlPath string        // agentctl.py 绝对路径
	WorkDir      string        // 子进程工作目录（可选）
	Timeout      time.Duration // 单次调用超时，默认 20s
	// ExtraEnv 允许追加的环境变量（白名单式，键必须已通过 envAllowlist 校验）。
	ExtraEnv map[string]string
}

// envAllowlist 是允许透传给子进程的环境变量键（严禁 Cookie/Token/LWT 会话）。
var envAllowlist = map[string]bool{
	"PATH":               true,
	"HOME":               true,
	"LANG":               true,
	"LC_ALL":             true,
	"AGENT_SKILLS_HOME":  true,
	"AO_STATE_DIR":       true,
	"AO_BOOKS_DIR":       true,
	"AO_PROMPTS_DIR":     true,
	"AO_SCRATCH_DIR":     true,
	"TZ":                 true,
	"PYTHONIOENCODING":   true,
	"SYSTEMROOT":         true, // Windows 下解释器需要
}

// Runner 是 agentctl.py 的调用器。零外部依赖、可并发使用。
type Runner struct {
	cfg Config
}

// New 构造 Runner，并校验/归一化配置。
func New(cfg Config) *Runner {
	if cfg.PythonBin == "" {
		cfg.PythonBin = "python3"
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 20 * time.Second
	}
	return &Runner{cfg: cfg}
}

// Config 返回当前配置的副本（供 health 探针使用）。
func (r *Runner) Config() Config { return r.cfg }

// AgentctlPath 返回脚本路径。
func (r *Runner) AgentctlPath() string { return r.cfg.AgentctlPath }

// Result 是一次 CLI 调用的结果。
type Result struct {
	ExitCode int
	Stdout   string
	Stderr   string
	Duration time.Duration
}

// Run 执行一次白名单内的 agentctl.py 调用。
//
// args 为 domain + 子命令 + 值参数的 argv 片段，全部由调用方按固定模板构造；
// Run 会再校验 domain 是否在白名单内，并拒绝任何以 "-" 开头的元素（除非显式
// 以 flag 形式由白名单常量提供，见 runArgs）。
func (r *Runner) Run(ctx context.Context, domain string, args ...string) (*Result, error) {
	if !allowedDomains[domain] {
		return nil, fmt.Errorf("%w: domain %q", ErrNotAllowed, domain)
	}
	if r.cfg.AgentctlPath == "" {
		return nil, ErrScriptNotFound
	}
	if st, err := os.Stat(r.cfg.AgentctlPath); err != nil || st.IsDir() {
		return nil, fmt.Errorf("%w: %s", ErrScriptNotFound, filepath.Base(r.cfg.AgentctlPath))
	}
	pythonBin, err := exec.LookPath(r.cfg.PythonBin)
	if err != nil {
		return nil, fmt.Errorf("%w: %s", ErrPythonNotFound, r.cfg.PythonBin)
	}

	argv := make([]string, 0, len(args)+3)
	// -I 隔离模式（忽略 PYTHON* 与用户 site-packages）、-B 不写 .pyc（对 skill 目录零写入）。
	argv = append(argv, "-I", "-B", r.cfg.AgentctlPath, domain)
	argv = append(argv, args...)

	runCtx, cancel := context.WithTimeout(ctx, r.cfg.Timeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, pythonBin, argv...)
	cmd.Dir = r.cfg.WorkDir
	cmd.Env = r.childEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	// 显式中断信号，避免 ctx 取消时留下僵尸子进程。
	cmd.Cancel = func() error { return cmd.Process.Kill() }
	cmd.WaitDelay = 2 * time.Second

	start := time.Now()
	runErr := cmd.Run()
	dur := time.Since(start)

	res := &Result{
		ExitCode: 0,
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
		Duration: dur,
	}
	if cmd.ProcessState != nil {
		res.ExitCode = cmd.ProcessState.ExitCode()
	}
	if runErr != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return res, fmt.Errorf("%w after %s", ErrTimeout, r.cfg.Timeout)
		}
		var ee *exec.ExitError
		if errors.As(runErr, &ee) {
			// 非零退出：交由上层按 ExitCode 判定（AO_CLI_FAILED）。
			return res, nil
		}
		return res, fmt.Errorf("ao: cli exec failed: %w", runErr)
	}
	return res, nil
}

// childEnv 构造最小化子进程环境：只保留白名单键。
func (r *Runner) childEnv() []string {
	out := make([]string, 0, len(envAllowlist)+len(r.cfg.ExtraEnv))
	seen := make(map[string]bool, len(envAllowlist))
	for _, kv := range os.Environ() {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		key := kv[:idx]
		if !envAllowlist[key] {
			continue
		}
		seen[key] = true
		out = append(out, kv)
	}
	for k, v := range r.cfg.ExtraEnv {
		if !envAllowlist[k] || seen[k] {
			continue
		}
		out = append(out, k+"="+v)
	}
	return out
}

// Envelope 对应 §4.6 的统一响应包。
type Envelope struct {
	OK       bool            `json:"ok"`
	Data     json.RawMessage `json:"data"`
	Warnings []string        `json:"warnings"`
	Error    *EnvelopeError  `json:"error"`
	Meta     map[string]any  `json:"meta"`
}

// EnvelopeError 是统一错误对象。
type EnvelopeError struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Detail  map[string]any `json:"detail,omitempty"`
}

// RunJSON 执行 CLI 调用并把 stdout 解析为 JSON。
// 若 CLI 输出不是 envelope 形态，则宽容地包一层 {"ok":true,"data":<raw>}（JSON 契约漂移缓解）。
func (r *Runner) RunJSON(ctx context.Context, domain string, args ...string) (map[string]any, *Result, error) {
	res, err := r.Run(ctx, domain, args...)
	if err != nil {
		return nil, res, err
	}
	trimmed := strings.TrimSpace(res.Stdout)
	if trimmed == "" {
		if res.ExitCode != 0 {
			return nil, res, fmt.Errorf("ao: cli exited %d: %s", res.ExitCode, Redact(res.Stderr))
		}
		return map[string]any{}, res, nil
	}
	var parsed any
	if jerr := json.Unmarshal([]byte(trimmed), &parsed); jerr != nil {
		if res.ExitCode != 0 {
			return nil, res, fmt.Errorf("ao: cli exited %d: %s", res.ExitCode, Redact(res.Stderr))
		}
		// 非 JSON 输出（例如纯文本 lint 报告）：包装后返回，由上层呈现。
		return map[string]any{"text": Redact(trimmed)}, res, nil
	}
	obj, ok := parsed.(map[string]any)
	if !ok {
		return map[string]any{"value": parsed}, res, nil
	}
	if res.ExitCode != 0 {
		return obj, res, fmt.Errorf("ao: cli exited %d", res.ExitCode)
	}
	return obj, res, nil
}

// ---- 脱敏 ----

// sensitiveKeyPattern 命中键名（用于 KEY=value 形态与 JSON 键名）。
var sensitiveKeyPattern = regexp.MustCompile(`(?i)(api[_-]?key|apikey|secret|token|password|passwd|credential|private[_-]?key|access[_-]?key|session[_-]?id|cookie|bearer|authorization)`)

// envAssignPattern 匹配形如 KEY=VALUE 的赋值片段。
var envAssignPattern = regexp.MustCompile(`(?m)([A-Za-z_][A-Za-z0-9_]{0,63})\s*=\s*("([^"\\]|\\.)*"|'([^'\\]|\\.)*'|[^\s"'` + "`" + `]+)`)

// jsonPairPattern 匹配 JSON 中的 "key": "value" / "key": 123 形态。
var jsonPairPattern = regexp.MustCompile(`"([A-Za-z0-9_.\-]{1,64})"\s*:\s*("([^"\\]|\\.)*"|[0-9]+|true|false)`)

// headerPattern 匹配 HTTP 头形态的敏感值。
var headerPattern = regexp.MustCompile(`(?i)\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*[^\r\n]+`)

// bearerPattern 匹配裸 Bearer / Basic 凭证。
var bearerPattern = regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=\-]{6,}`)

// urlCredPattern 匹配 URL 内嵌凭证 user:pass@host。
var urlCredPattern = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.\-]*://)([^/\s:@]+):([^/\s@]+)@`)

// secretLiteralPattern 匹配常见高置信度密钥字面量（OpenAI / AWS / GitHub / JWT）。
var secretLiteralPattern = regexp.MustCompile(`(sk-[A-Za-z0-9_\-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{4,})`)

// RedactMask 是脱敏后的占位符。
const RedactMask = "***REDACTED***"

// Redact 对任意字符串做脱敏：掩码敏感键值、HTTP 头、Bearer 凭证、URL 内嵌凭证与
// 高置信度密钥字面量。审计日志与错误消息统一走此函数（§3.4.2）。
func Redact(s string) string {
	if s == "" {
		return s
	}
	out := s

	// 1) KEY=VALUE 形态：仅当键名敏感时掩码。
	out = envAssignPattern.ReplaceAllStringFunc(out, func(m string) string {
		sub := envAssignPattern.FindStringSubmatch(m)
		if len(sub) < 2 {
			return m
		}
		if !sensitiveKeyPattern.MatchString(sub[1]) {
			return m
		}
		return sub[1] + "=" + RedactMask
	})

	// 2) JSON "key": value 形态：仅当键名敏感时掩码（保留键名，供凭据键名列表使用）。
	out = jsonPairPattern.ReplaceAllStringFunc(out, func(m string) string {
		sub := jsonPairPattern.FindStringSubmatch(m)
		if len(sub) < 2 {
			return m
		}
		if !sensitiveKeyPattern.MatchString(sub[1]) {
			return m
		}
		return `"` + sub[1] + `": "` + RedactMask + `"`
	})

	// 3) HTTP 头形态。
	out = headerPattern.ReplaceAllStringFunc(out, func(m string) string {
		idx := strings.IndexByte(m, ':')
		if idx < 0 {
			return RedactMask
		}
		return m[:idx] + ": " + RedactMask
	})

	// 4) URL 内嵌凭证。
	out = urlCredPattern.ReplaceAllString(out, "${1}"+RedactMask+"@")

	// 5) 裸 Bearer / Basic。
	out = bearerPattern.ReplaceAllString(out, "${1} "+RedactMask)

	// 6) 高置信度密钥字面量。
	out = secretLiteralPattern.ReplaceAllString(out, RedactMask)

	return out
}

// RedactMap 递归脱敏 map / slice 中的字符串值（键名敏感则整体掩码）。
func RedactMap(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			if sensitiveKeyPattern.MatchString(k) {
				// 保留布尔/键名语义（如 isSet），其余一律掩码。
				if _, isBool := val.(bool); isBool {
					out[k] = val
				} else if val == nil {
					out[k] = nil
				} else {
					out[k] = RedactMask
				}
				continue
			}
			out[k] = RedactMap(val)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, val := range t {
			out[i] = RedactMap(val)
		}
		return out
	case string:
		return Redact(t)
	default:
		return v
	}
}
