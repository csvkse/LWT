package anomaly

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"sort"
	"strings"
	"sync"

	"linuxwebtool.local/remote-build/internal/model"
)

// ANSI / OSC sanitizer patterns (mirrors LinuxWebTool AnsiOutputSanitizer.cs).
var (
	oscPattern         = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	csiPattern         = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)
	nakedOsc133Pattern = regexp.MustCompile(`(?:\x1b)?\]133;[A-Za-z](?:;[0-9]+)?(?:\x07|\x1b\\)?`)
	controlCharsPat    = regexp.MustCompile(`[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]`)

	// Generic credential scrubbing regexes.
	bearerPat      = regexp.MustCompile(`(?i)(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._\-+/=]{8,}`)
	apiKeyPat      = regexp.MustCompile(`\b(sk|ghp|gho|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{12,}\b`)
	urlCredsPat    = regexp.MustCompile(`(https?|ssh|git|ftp)://([^:/\s]+):([^@/\s]+)@`)
	envSecretPat   = regexp.MustCompile(`(?i)((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*["']?)[^\s"'&,;]{6,}`)
	pemBeginMarker = "-----" + "BEGIN "
	pemEndMarker   = "-----" + "END "
	pemBlockPat    = regexp.MustCompile(`(?s)` + pemBeginMarker + `[A-Z0-9 ]*PRIVATE KEY-----.*?` + pemEndMarker + `[A-Z0-9 ]*PRIVATE KEY-----`)
	digitsAndHexRe = regexp.MustCompile(`\b(?:0x[0-9a-fA-F]+|\d{3,})\b`)
)

// SanitizeANSI strips OSC, CSI, naked OSC-133 markers, and stray C0 control characters.
func SanitizeANSI(input string) string {
	if input == "" {
		return ""
	}
	s := oscPattern.ReplaceAllString(input, "")
	s = csiPattern.ReplaceAllString(s, "")
	s = nakedOsc133Pattern.ReplaceAllString(s, "")
	s = controlCharsPat.ReplaceAllString(s, "")
	return s
}

// Scrubber is a bounded, length-descending secret masker (mirrors SecretScrubber.cs).
type Scrubber struct {
	mu       sync.RWMutex
	secrets  []string
	snapshot []string
}

const (
	maxRegisteredSecrets = 512
	minSecretLen         = 4
)

// NewScrubber creates a new secret scrubber.
func NewScrubber() *Scrubber {
	return &Scrubber{}
}

// Register adds a literal secret value to be masked.
func (s *Scrubber) Register(val string) {
	if s == nil || len(val) < minSecretLen {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, existing := range s.secrets {
		if existing == val {
			return
		}
	}
	if len(s.secrets) >= maxRegisteredSecrets {
		s.secrets = s.secrets[1:]
	}
	s.secrets = append(s.secrets, val)
	snap := make([]string, len(s.secrets))
	copy(snap, s.secrets)
	sort.Slice(snap, func(i, j int) bool { return len(snap[i]) > len(snap[j]) })
	s.snapshot = snap
}

// Scrub masks registered literal secrets plus common credential/key patterns.
func (s *Scrubber) Scrub(text string) string {
	if text == "" {
		return ""
	}
	out := text
	if s != nil {
		s.mu.RLock()
		snap := s.snapshot
		s.mu.RUnlock()
		for _, sec := range snap {
			if strings.Contains(out, sec) {
				out = strings.ReplaceAll(out, sec, "***")
			}
		}
	}
	out = pemBlockPat.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
	out = urlCredsPat.ReplaceAllString(out, "$1://$2:***@")
	out = bearerPat.ReplaceAllString(out, "$1***")
	out = apiKeyPat.ReplaceAllString(out, "***")
	out = envSecretPat.ReplaceAllString(out, "$1***")
	return out
}

// Classification holds structured anomaly output for reporting and dedupe.
type Classification struct {
	Class          string
	Severity       string
	ShouldNotify   bool
	Summary        string
	RootCauseLines []string
	TailLines      []string
	DedupeKey      string
}

var rootErrPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\berror\s+[A-Z]{1,4}\d{3,5}:`),          // MSBuild/C# CS0103, MSB3021
	regexp.MustCompile(`(?i)\berror\[E\d+\]:`),                       // Rust
	regexp.MustCompile(`(?i)(?:^|\s)(?:fatal\s+)?error(?::|\s)`),     // GCC/Go/Node/Docker
	regexp.MustCompile(`(?i)\bfailed\s+(?:to|test|build)\b`),         // Generic failures
	regexp.MustCompile(`(?i)\bundefined:\s`),                         // Go undefined symbol
	regexp.MustCompile(`(?i)\bpanic:\s`),                             // Go panic
	regexp.MustCompile(`(?i)\btraceback\s+\(most recent call last\)`),// Python
	regexp.MustCompile(`(?i)no space left on device|enospc`),         // Disk full
	regexp.MustCompile(`(?i)out of memory|oom-kill|killed`),          // OOM
}

// Classify analyzes a completed/failed job's metadata and sanitized log lines.
func Classify(projectID, hostID, state, failedPhase string, exitCode int, cancelRequested, hung bool, rawLines []string) Classification {
	clean := make([]string, 0, len(rawLines))
	for _, l := range rawLines {
		s := strings.TrimSpace(SanitizeANSI(l))
		if s != "" {
			clean = append(clean, s)
		}
	}

	tail := tailSlice(clean, 20)
	root := extractRootCause(clean, 10)
	joined := strings.ToLower(strings.Join(clean, "\n"))

	res := Classification{
		TailLines:      tail,
		RootCauseLines: root,
		Severity:       "error",
		ShouldNotify:   true,
	}

	switch {
	case state == model.StateCancelled || cancelRequested:
		res.Class = model.AnomalyCancelledByUser
		res.Severity = "info"
		res.ShouldNotify = false
		res.Summary = "用户主动取消了本次构建任务"
		return res
	case state == model.StateSucceeded:
		res.Class = model.AnomalyNone
		res.Severity = "info"
		res.ShouldNotify = false
		res.Summary = "构建成功"
		return res
	case hung:
		res.Class = model.AnomalyHungNoOutput
		res.Severity = "error"
		res.Summary = "构建进程长时间无输出（疑似挂起），已由静默看门狗终止"
	case state == model.StateTimedOut:
		res.Class = model.AnomalyTimeout
		res.Severity = "error"
		res.Summary = "构建超出总超时时间预算，已终止远端进程组"
	case strings.Contains(joined, "no space left on device") || strings.Contains(joined, "enospc"):
		res.Class = model.AnomalyDiskFull
		res.Severity = "critical"
		res.Summary = "远端构建主机磁盘空间不足（ENOSPC）"
	case exitCode == 137 || strings.Contains(joined, "oom-kill") || strings.Contains(joined, "out of memory"):
		res.Class = model.AnomalyOOMKilled
		res.Severity = "critical"
		res.Summary = "构建进程疑似触发内存溢出（OOM / SIGKILL 137）"
	case failedPhase == model.StatePreflight:
		res.Class = model.AnomalyPreflightError
		res.Severity = "error"
		res.Summary = "远端预检失败（SSH 连通性、指纹、工具链或磁盘余量不满足）"
	case failedPhase == model.StateSyncing || failedPhase == model.StatePreparingEnv:
		res.Class = model.AnomalySyncError
		res.Severity = "error"
		res.Summary = "源码同步或远端工作区准备失败"
	case failedPhase == model.StateTesting:
		res.Class = model.AnomalyTestFailure
		res.Severity = "error"
		res.Summary = "远端单元测试或验证步骤失败"
	default:
		res.Class = model.AnomalyCompileError
		res.Severity = "error"
		res.Summary = "远端构建命令返回非零退出码"
	}

	sig := res.Class
	if len(root) > 0 {
		sig = res.Class + "|" + normalizeSignature(root[0])
	} else if len(tail) > 0 {
		sig = res.Class + "|" + normalizeSignature(tail[len(tail)-1])
	}
	sum := sha256.Sum256([]byte(projectID + "|" + hostID + "|" + sig))
	res.DedupeKey = "rb:" + hex.EncodeToString(sum[:8])
	return res
}

func extractRootCause(lines []string, maxOut int) []string {
	for i, line := range lines {
		for _, re := range rootErrPatterns {
			if re.MatchString(line) {
				start := i
				if start > 1 {
					start = i - 1
				}
				end := i + maxOut - 1
				if end > len(lines) {
					end = len(lines)
				}
				out := make([]string, end-start)
				copy(out, lines[start:end])
				return out
			}
		}
	}
	return tailSlice(lines, maxOut)
}

func tailSlice(lines []string, n int) []string {
	if len(lines) <= n {
		cp := make([]string, len(lines))
		copy(cp, lines)
		return cp
	}
	cp := make([]string, n)
	copy(cp, lines[len(lines)-n:])
	return cp
}

// NextActionHint returns a deterministic, machine-actionable hint for AI Agents.
func NextActionHint(errorClass string) string {
	switch errorClass {
	case model.AnomalyPreflightError:
		return "检查远端 SSH/Docker 连通性与工具链版本（调用 remote_build_probe_host），必要时切换传输后端"
	case model.AnomalySyncError:
		return "调用 remote_build_plan 检查排除规则与敏感拦截，排查网络波动或越界符号链接后重试"
	case model.AnomalyDiskFull:
		return "先调用 remote_build_gc(dryRun=true) 预览并清理远端历史任务/BuildKit 缓存，再重新构建"
	case model.AnomalyOOMKilled:
		return "降低远端并发编译数（如 -j2 / -p:MaxCpuCount=2）或扩容远端内存/swap"
	case model.AnomalyCompileError:
		return "优先定位 rootCauseLines 中的首个编译错误，在本地源码修复后重新调用 remote_build_start"
	case model.AnomalyTestFailure:
		return "检查 rootCauseLines 中的失败用例，修复源码或测试断言后重试"
	case model.AnomalyTimeout, model.AnomalyHungNoOutput:
		return "检查构建是否卡在交互式提示或网络拉取（确认代理/镜像源），必要时调高 timeoutSec"
	case model.AnomalyCancelledByUser:
		return "任务已被主动取消，无需自动重试"
	default:
		return ""
	}
}

func normalizeSignature(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = digitsAndHexRe.ReplaceAllString(s, "#")
	if len(s) > 120 {
		s = s[:120]
	}
	return s
}
