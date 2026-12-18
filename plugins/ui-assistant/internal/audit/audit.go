package audit

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
)

const (
	MaxFileBytes = 16 * 1024 * 1024
	MaxArgsBytes = 256
)

// Entry is a sanitized metadata-only audit record (no prompt/reply bodies, no secrets).
type Entry struct {
	Ts             string `json:"ts"`
	SessionID      string `json:"sessionId,omitempty"`
	Actor          string `json:"actor,omitempty"`
	Mode           string `json:"mode,omitempty"`
	Tool           string `json:"tool"`
	Risk           string `json:"risk,omitempty"`
	ApprovalID     string `json:"approvalId,omitempty"`
	ApprovalResult string `json:"approvalResult,omitempty"`
	Result         string `json:"result"`
	DurationMs     int64  `json:"durationMs,omitempty"`
	ErrorCode      string `json:"errorCode,omitempty"`
	PageRoute      string `json:"pageRoute,omitempty"`
	ClientID       string `json:"clientId,omitempty"`
	ArgsSummary    string `json:"argsSummary,omitempty"`
}

// Logger appends JSONL audit records with bounded rotation.
type Logger struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
}

// Open prepares the audit directory.
func Open(path string) (*Logger, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	return &Logger{path: path, maxBytes: MaxFileBytes}, nil
}

// Path returns the audit file path.
func (l *Logger) Path() string { return l.path }

// Append sanitizes and writes one entry as a JSON line (0600).
func (l *Logger) Append(e Entry) error {
	if l == nil {
		return nil
	}
	e.Ts = sanitizeField(e.Ts, 40)
	if e.Ts == "" {
		e.Ts = time.Now().UTC().Format(time.RFC3339Nano)
	}
	e.SessionID = sanitizeField(e.SessionID, 80)
	e.Actor = sanitizeField(e.Actor, 120)
	e.Mode = sanitizeField(e.Mode, 32)
	e.Tool = sanitizeField(e.Tool, 128)
	e.Risk = sanitizeField(e.Risk, 8)
	e.ApprovalID = sanitizeField(e.ApprovalID, 80)
	e.ApprovalResult = sanitizeField(e.ApprovalResult, 32)
	e.Result = sanitizeField(e.Result, 32)
	e.ErrorCode = sanitizeField(e.ErrorCode, 64)
	e.PageRoute = sanitizeField(e.PageRoute, 256)
	e.ClientID = sanitizeField(e.ClientID, 80)
	if e.ArgsSummary != "" {
		s, _ := policy.RedactAndTruncate(e.ArgsSummary, MaxArgsBytes)
		e.ArgsSummary = s
	}
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	line = append(line, '\n')

	l.mu.Lock()
	defer l.mu.Unlock()
	if info, err := os.Stat(l.path); err == nil && info.Size()+int64(len(line)) > l.maxBytes {
		rotated := l.path + ".1"
		_ = os.Remove(rotated)
		if err := os.Rename(l.path, rotated); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(line); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	_ = os.Chmod(l.path, 0o600)
	return nil
}

func sanitizeField(s string, maxBytes int) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
	s, _ = policy.RedactAndTruncate(s, maxBytes)
	return s
}

// Read returns up to limit matching entries in chronological order (latest window).
func (l *Logger) Read(limit int, sessionID string) ([]Entry, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	f, err := os.Open(l.path)
	if errors.Is(err, os.ErrNotExist) {
		return []Entry{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	ring := make([]Entry, 0, limit)
	for sc.Scan() {
		var e Entry
		if err := json.Unmarshal(sc.Bytes(), &e); err != nil {
			continue
		}
		if sessionID != "" && e.SessionID != sessionID {
			continue
		}
		if len(ring) == limit {
			copy(ring, ring[1:])
			ring[len(ring)-1] = e
		} else {
			ring = append(ring, e)
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	return ring, nil
}
