package mask

import (
	"regexp"
	"strings"
)

var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)Bearer\s+[A-Za-z0-9._\-]{8,}`),
	regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_\-]{8,}\b`),
	regexp.MustCompile(`\bsk-[A-Za-z0-9_\-]{12,}\b`),
	regexp.MustCompile(`\blwt_acp_[A-Za-z0-9_\-]{8,}\b`),
	regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{12,}\b`),
}

// Redact removes literal secrets and common credential patterns from strings.
func Redact(raw string, secrets ...string) string {
	out := raw
	for _, s := range secrets {
		if len(s) >= 6 {
			out = strings.ReplaceAll(out, s, "[REDACTED]")
		}
	}
	for _, re := range secretPatterns {
		out = re.ReplaceAllString(out, "[REDACTED]")
	}
	return out
}

// Preview returns a non-sensitive masked preview of a token.
func Preview(token string) string {
	if token == "" {
		return ""
	}
	if len(token) <= 10 {
		return "****"
	}
	return token[:4] + "..." + token[len(token)-4:]
}
