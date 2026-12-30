package security

import (
	"net/http"
	"regexp"
	"strings"
)

var (
	secretParamRe = regexp.MustCompile(`(?i)(token|api[_-]?key|password|secret|authorization)=([^&\s]+)`)
	bearerRe      = regexp.MustCompile(`(?i)(Bearer\s+)[A-Za-z0-9._\-~+/]+=*`)
)

// RedactText masks credentials and tokens in log or error strings.
func RedactText(s string) string {
	s = secretParamRe.ReplaceAllString(s, "$1=[REDACTED]")
	s = bearerRe.ReplaceAllString(s, "${1}[REDACTED]")
	return s
}

// RedactHeaders returns a copy of headers with sensitive values masked.
func RedactHeaders(h map[string]string) map[string]string {
	if len(h) == 0 {
		return nil
	}
	out := make(map[string]string, len(h))
	for k, v := range h {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "authorization" || lk == "cookie" || lk == "set-cookie" ||
			strings.Contains(lk, "token") || strings.Contains(lk, "secret") ||
			strings.Contains(lk, "key") || strings.Contains(lk, "password") {
			out[k] = "[REDACTED]"
		} else {
			out[k] = v
		}
	}
	return out
}

// ValidateSameOrigin checks Origin/Referer headers on mutating HTTP requests
// when present, rejecting obvious cross-site requests.
func ValidateSameOrigin(r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
		return true
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" || origin == "null" {
		return true
	}
	host := r.Host
	if host == "" {
		return true
	}
	// Strip scheme from origin.
	o := strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://")
	if idx := strings.IndexByte(o, '/'); idx >= 0 {
		o = o[:idx]
	}
	return strings.EqualFold(o, host)
}
