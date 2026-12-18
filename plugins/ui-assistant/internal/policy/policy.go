package policy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Version identifies the static risk table revision.
const Version = "2026-12-16.1"

// Standard error codes shared by policy, approvals and transport.
const (
	CodePolicyDenied       = "POLICY_DENIED"
	CodeForbiddenByPolicy  = "FORBIDDEN_BY_POLICY"
	CodeInvalidSchema      = "INVALID_SCHEMA"
	CodeLimitReached       = "LIMIT_REACHED"
	CodeUnknownTool        = "UNKNOWN_TOOL"
	CodeSessionLocked      = "SESSION_LOCKED"
	CodeApprovalMismatch   = "APPROVAL_MISMATCH"
	CodeApprovalExpired    = "APPROVAL_EXPIRED"
	CodeApprovalConsumed   = "APPROVAL_CONSUMED"
	CodeStrongConfirmReq   = "STRONG_CONFIRM_REQUIRED"
	CodeToolTimeout        = "TOOL_TIMEOUT"
	CodeUnauthorized       = "UNAUTHORIZED"
	CodeSessionNotFound    = "SESSION_NOT_FOUND"
	CodeSessionClosed      = "SESSION_CLOSED"
	CodeSessionBusy        = "SESSION_BUSY"
	CodeClientIDRequired   = "CLIENT_ID_REQUIRED"
	CodeApprovalNotFound   = "APPROVAL_NOT_FOUND"
	CodeUnknownToolCall    = "UNKNOWN_TOOL_CALL"
	CodeProviderError      = "PROVIDER_ERROR"
	CodeMissingModelKey    = "MISSING_MODEL_KEY"
	CodeInvalidConfig      = "INVALID_CONFIG"
	CodeInvalidRequest     = "INVALID_REQUEST"
	CodeCancelled          = "CANCELLED"
	CodeDisconnected       = "DISCONNECTED"
	CodeTurnCancelled      = "TURN_CANCELLED"
	CodeInternalError      = "INTERNAL_ERROR"
)

// Risk is a deterministic risk tier assigned by the static catalog.
type Risk string

const (
	RiskR0 Risk = "R0"
	RiskR1 Risk = "R1"
	RiskR2 Risk = "R2"
	RiskR3 Risk = "R3"
	RiskR4 Risk = "R4"
)

// Mode is the per-session permission mode.
type Mode string

const (
	ModeReadOnly    Mode = "read_only"
	ModeReadWrite   Mode = "read_write"
	ModeAutoApprove Mode = "auto_approve"
)

// ValidMode reports whether m is a supported session mode.
func ValidMode(m Mode) bool {
	return m == ModeReadOnly || m == ModeReadWrite || m == ModeAutoApprove
}

// Decision is the deterministic outcome of applying mode + allowR3 to a risk tier.
type Decision struct {
	Allowed          bool   `json:"allowed"`
	RequiresApproval bool   `json:"requiresApproval"`
	StrongConfirm    bool   `json:"strongConfirm"`
	AutoApproved     bool   `json:"autoApproved,omitempty"`
	ErrorCode        string `json:"errorCode,omitempty"`
	Reason           string `json:"reason,omitempty"`
	Impact           string `json:"impact,omitempty"`
}

// Evaluate applies the R0-R4 matrix. It never inspects model output.
func Evaluate(risk Risk, mode Mode, allowR3 bool) Decision {
	switch risk {
	case RiskR4:
		return Decision{ErrorCode: CodeForbiddenByPolicy, Reason: "R4 is forbidden in every mode"}
	case RiskR0:
		if !ValidMode(mode) {
			return Decision{ErrorCode: CodePolicyDenied, Reason: "invalid session mode"}
		}
		return Decision{Allowed: true, AutoApproved: mode == ModeAutoApprove}
	case RiskR1:
		if mode != ModeReadWrite && mode != ModeAutoApprove {
			return Decision{ErrorCode: CodePolicyDenied, Reason: "R1 requires read_write or auto_approve mode"}
		}
		return Decision{Allowed: true, AutoApproved: mode == ModeAutoApprove}
	case RiskR2:
		if mode == ModeReadOnly {
			return Decision{ErrorCode: CodePolicyDenied, Reason: "R2 requires read_write or auto_approve mode"}
		}
		if mode == ModeAutoApprove {
			return Decision{Allowed: true, AutoApproved: true}
		}
		return Decision{
			Allowed:          true,
			RequiresApproval: true,
			Impact:           "将修改业务配置，需单次人工确认；批准仅对当前参数有效。",
		}
	case RiskR3:
		if mode == ModeReadOnly {
			return Decision{ErrorCode: CodePolicyDenied, Reason: "R3 requires read_write or auto_approve mode"}
		}
		if !allowR3 {
			return Decision{ErrorCode: CodePolicyDenied, Reason: "R3 is disabled by configuration (allowR3=false)"}
		}
		if mode == ModeAutoApprove {
			return Decision{Allowed: true, AutoApproved: true}
		}
		return Decision{
			Allowed:          true,
			RequiresApproval: true,
			StrongConfirm:    true,
			Impact:           "高危操作：逐次显式强确认，不提供会话豁免；不可撤销时不可自动重试。",
		}
	default:
		return Decision{ErrorCode: CodeForbiddenByPolicy, Reason: "unknown risk tier"}
	}
}

var (
	reJWT          = regexp.MustCompile(`eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*`)
	reBearer       = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{4,}`)
	reCookieHeader = regexp.MustCompile(`(?i)\b(?:set-)?cookie\s*[:=]\s*[^\r\n]+`)
	reAuthHeader   = regexp.MustCompile(`(?i)\bauthorization\s*[:=]\s*[^\r\n,;}]+`)
	reKVSecret     = regexp.MustCompile(`(?i)\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|lwt_token)\b\s*[:=]\s*"?([^\s"&,;}\r\n]+)"?`)
	reSkKey        = regexp.MustCompile(`sk-[A-Za-z0-9_-]{8,}`)
)

var sensitiveKeyExact = map[string]bool{
	"password": true, "passwd": true, "pwd": true, "passphrase": true,
	"secret": true, "clientsecret": true, "secretkey": true, "privatekey": true,
	"token": true, "accesstoken": true, "refreshtoken": true, "idtoken": true,
	"authtoken": true, "sessiontoken": true, "lwttoken": true, "jwt": true,
	"apikey": true, "apikeys": true, "key": true, "accesskey": true, "signingkey": true,
	"authorization": true, "cookie": true, "setcookie": true,
	"credential": true, "credentials": true, "bearer": true, "auth": true,
}

// IsSensitiveKey reports whether a JSON/object field name must be redacted.
func IsSensitiveKey(key string) bool {
	k := strings.ToLower(strings.TrimSpace(key))
	k = strings.NewReplacer("-", "", "_", "", " ", "").Replace(k)
	if sensitiveKeyExact[k] {
		return true
	}
	for _, suffix := range []string{"password", "passwd", "secret", "token", "cookie", "credential", "apikey"} {
		if strings.HasSuffix(k, suffix) && len(k) > len(suffix) {
			return true
		}
	}
	return false
}

// RedactString removes JWT, Bearer, Cookie, Authorization and key=value secrets from text.
func RedactString(s string) string {
	if s == "" {
		return s
	}
	out := reJWT.ReplaceAllString(s, "[REDACTED]")
	out = reBearer.ReplaceAllString(out, "Bearer [REDACTED]")
	out = reCookieHeader.ReplaceAllString(out, "Cookie: [REDACTED]")
	out = reAuthHeader.ReplaceAllString(out, "Authorization: [REDACTED]")
	out = reKVSecret.ReplaceAllString(out, "$1=[REDACTED]")
	out = reSkKey.ReplaceAllString(out, "[REDACTED]")
	return out
}

// RedactValue deep-copies a JSON-like value with sensitive fields/strings redacted.
func RedactValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			if IsSensitiveKey(k) {
				out[k] = "[REDACTED]"
				continue
			}
			out[k] = RedactValue(val)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, val := range x {
			out[i] = RedactValue(val)
		}
		return out
	case string:
		return RedactString(x)
	default:
		return v
	}
}

// RedactJSON parses raw JSON, redacts recursively and re-marshals it.
func RedactJSON(raw []byte) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage(`null`)
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		b, _ := json.Marshal(RedactString(string(raw)))
		return b
	}
	b, err := json.Marshal(RedactValue(v))
	if err != nil {
		return json.RawMessage(`null`)
	}
	return b
}

// TruncateString bounds a string to maxBytes on a UTF-8 boundary.
func TruncateString(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s, false
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut], true
}

// RedactAndTruncate redacts then bounds a string.
func RedactAndTruncate(s string, maxBytes int) (string, bool) {
	return TruncateString(RedactString(s), maxBytes)
}

// SummarizeArgs produces the <=256 char audit/approval argument summary.
func SummarizeArgs(args any) string {
	raw, err := json.Marshal(RedactValue(normalizeJSON(args)))
	if err != nil {
		return "[REDACTED]"
	}
	s, _ := TruncateString(string(raw), 256)
	return s
}

func normalizeJSON(v any) any {
	switch x := v.(type) {
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i
		}
		if f, err := x.Float64(); err == nil {
			return f
		}
		return x.String()
	case float64:
		if x == float64(int64(x)) {
			return int64(x)
		}
		return x
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = normalizeJSON(val)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, val := range x {
			out[i] = normalizeJSON(val)
		}
		return out
	default:
		return v
	}
}

// CanonicalJSON marshals a JSON value deterministically (sorted object keys, normalized numbers).
func CanonicalJSON(v any) ([]byte, error) {
	return json.Marshal(normalizeJSON(v))
}

// ArgsHash returns SHA-256 hex over canonical JSON arguments.
func ArgsHash(args any) string {
	b, err := CanonicalJSON(args)
	if err != nil {
		b = []byte(fmt.Sprintf("%v", args))
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// ParseJSONValue decodes raw JSON with json.Number preserved.
func ParseJSONValue(raw []byte) (any, error) {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	return v, nil
}

// CheckDangerousCommand blocks clearly destructive shell patterns for command tools.
func CheckDangerousCommand(tool string, args any) (bool, string) {
	if tool != "terminal_execute_command" && tool != "command_run" && tool != "docker_action" {
		return false, ""
	}
	m, _ := args.(map[string]any)
	cmd, _ := m["command"].(string)
	low := strings.ToLower(strings.Join(strings.Fields(cmd), " "))
	if low == "" {
		return false, ""
	}
	patterns := []string{
		"rm -rf /", "rm -fr /", "rm --recursive --force /", "mkfs", "dd if=", "shutdown", "reboot", "poweroff", "halt",
		":(){", "chmod -r 777 /", "chown -r", "> /dev/sd", ">/dev/sd", "wipefs", "fdisk", "parted", "init 0", "init 6",
	}
	for _, p := range patterns {
		if strings.Contains(low, p) {
			return true, "destructive command pattern blocked: " + p
		}
	}
	if strings.Contains(low, "rm ") && strings.Contains(low, " -rf") && (strings.HasSuffix(low, " /") || strings.Contains(low, " /*") || strings.Contains(low, " / ")) {
		return true, "recursive root deletion is blocked"
	}
	return false, ""
}
