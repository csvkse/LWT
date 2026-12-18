package obs

import (
	"regexp"
	"strings"
)

var (
	clientKeyRe  = regexp.MustCompile(`lwt_gw_[A-Za-z0-9_-]+`)
	controlRe    = regexp.MustCompile(`lwt_ctl_[A-Za-z0-9_-]+`)
	skKeyRe      = regexp.MustCompile(`sk-[A-Za-z0-9_-]{8,}`)
	authHeaderRe = regexp.MustCompile(`(?i)(authorization|x-api-key|x-goog-api-key|x-lwt-internal-secret)\s*[:=]\s*[^\s,;]+`)
)

// MaskSecret removes common credential shapes from strings before logging/echoing.
func MaskSecret(s string) string {
	if s == "" {
		return s
	}
	out := clientKeyRe.ReplaceAllString(s, "[REDACTED]")
	out = controlRe.ReplaceAllString(out, "[REDACTED]")
	out = skKeyRe.ReplaceAllString(out, "[REDACTED]")
	out = authHeaderRe.ReplaceAllString(out, "$1: [REDACTED]")
	return out
}

// SanitizeError returns a short, credential-free message for safe display.
func SanitizeError(msg string) string {
	msg = strings.TrimSpace(MaskSecret(msg))
	if len(msg) > 300 {
		msg = msg[:300]
	}
	return msg
}
