package parser

import (
	"regexp"
	"strconv"
	"strings"
)

// Diagnostics holds incremental parsed counts and optional step progress.
type Diagnostics struct {
	StepCurrent  int
	StepTotal    int
	StepLabel    string
	WarningCount int
	ErrorCount   int
}

var (
	buildKitStep = regexp.MustCompile(`^#\d+\s+\[(\d+)/(\d+)\]\s*(.*)$`)
	genericStep  = regexp.MustCompile(`^\[(\d+)/(\d+)\]\s*(.*)$`)
	warningLine  = regexp.MustCompile(`(?i)(?:\bwarning\s+[A-Z]{1,4}\d{3,5}:|\bwarning(?::|\s+)|^warn\b)`)
	errorLine    = regexp.MustCompile(`(?i)(?:\berror\s+[A-Z]{1,4}\d{3,5}:|\berror\[E\d+\]:|\bfatal\s+error:|\berror:\s|\bundefined:\s|\bFAIL\t)`)
)

// ParseLine extracts progress/warning/error signals from a single sanitized log line.
func (d *Diagnostics) ParseLine(line string) bool {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return false
	}
	changed := false
	if m := buildKitStep.FindStringSubmatch(trimmed); m != nil {
		cur, _ := strconv.Atoi(m[1])
		tot, _ := strconv.Atoi(m[2])
		if tot > 0 && cur <= tot {
			d.StepCurrent, d.StepTotal = cur, tot
			d.StepLabel = truncate(m[3], 80)
			changed = true
		}
	} else if m := genericStep.FindStringSubmatch(trimmed); m != nil {
		cur, _ := strconv.Atoi(m[1])
		tot, _ := strconv.Atoi(m[2])
		if tot > 0 && cur <= tot && tot <= 5000 {
			d.StepCurrent, d.StepTotal = cur, tot
			d.StepLabel = truncate(m[3], 80)
			changed = true
		}
	}
	if errorLine.MatchString(trimmed) {
		d.ErrorCount++
		changed = true
	} else if warningLine.MatchString(trimmed) {
		d.WarningCount++
		changed = true
	}
	return changed
}

func truncate(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}
