package auth

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	auditFileName     = "audit.jsonl"
	DefaultMaxBytes   = 10 * 1024 * 1024 // 10 MiB
	DefaultMaxBackups = 5
	maxReasonLen      = 256
)

var reSecretToken = regexp.MustCompile(`lwt_(?:obs|live)_[A-Za-z0-9_-]+`)

// AuditEntry 表示一条脱敏后的审计日志记录（严禁包含明文 Token 与笔记正文）。
type AuditEntry struct {
	TS         string `json:"ts"`
	RequestID  string `json:"requestId,omitempty"`
	Channel    string `json:"channel,omitempty"`
	TokenID    string `json:"tokenId,omitempty"`
	ClientIP   string `json:"clientIp,omitempty"`
	Action     string `json:"action"`
	VaultID    string `json:"vaultId,omitempty"`
	Path       string `json:"path,omitempty"`
	Outcome    string `json:"outcome"` // allow | deny | error | conflict
	Reason     string `json:"reason,omitempty"`
	HTTPStatus int    `json:"httpStatus,omitempty"`
	LatencyMs  int64  `json:"latencyMs,omitempty"`
	ETagBefore string `json:"etagBefore,omitempty"`
	ETagAfter  string `json:"etagAfter,omitempty"`
}

// AuditQuery 审计查询过滤条件。
type AuditQuery struct {
	TokenID string
	VaultID string
	Action  string
	Outcome string
	Channel string
	Since   *time.Time
	Until   *time.Time
	Limit   int
}

// AuditLogger 将审计记录以 JSONL 追加写入 {stateDir}/audit.jsonl，支持单文件 10 MiB 自动轮转并保留 5 份。
type AuditLogger struct {
	mu         sync.Mutex
	filePath   string
	maxBytes   int64
	maxBackups int
	now        func() time.Time
}

// NewAuditLogger 创建默认配置的审计记录器（10 MiB 轮转，保留 5 份）。
func NewAuditLogger(stateDir string) (*AuditLogger, error) {
	return NewAuditLoggerWithConfig(stateDir, DefaultMaxBytes, DefaultMaxBackups)
}

// NewAuditLoggerWithConfig 创建自定义阈值与保留份数的审计记录器。
func NewAuditLoggerWithConfig(stateDir string, maxBytes int64, maxBackups int) (*AuditLogger, error) {
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, err
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	if maxBackups <= 0 {
		maxBackups = DefaultMaxBackups
	}
	return &AuditLogger{
		filePath:   filepath.Join(stateDir, auditFileName),
		maxBytes:   maxBytes,
		maxBackups: maxBackups,
		now:        func() time.Time { return time.Now().UTC() },
	}, nil
}

// Log 脱敏并追加写入单条审计日志，超出 maxBytes 时自动轮转并仅保留 maxBackups 份历史文件。
func (l *AuditLogger) Log(entry AuditEntry) error {
	if entry.TS == "" {
		entry.TS = l.now().Format(time.RFC3339Nano)
	}
	entry = sanitizeAuditEntry(entry)
	line, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	line = append(line, '\n')

	l.mu.Lock()
	defer l.mu.Unlock()

	if fi, err := os.Stat(l.filePath); err == nil {
		if fi.Size()+int64(len(line)) > l.maxBytes {
			if err := l.rotateLocked(); err != nil {
				return err
			}
		}
	}

	f, err := os.OpenFile(l.filePath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(line); err != nil {
		return err
	}
	return nil
}

func (l *AuditLogger) rotateLocked() error {
	// 删除超出保留份数的最旧文件，依次将 .N-1 移至 .N
	oldest := fmt.Sprintf("%s.%d", l.filePath, l.maxBackups)
	_ = os.Remove(oldest)
	for i := l.maxBackups - 1; i >= 1; i-- {
		src := fmt.Sprintf("%s.%d", l.filePath, i)
		dst := fmt.Sprintf("%s.%d", l.filePath, i+1)
		if _, err := os.Stat(src); err == nil {
			_ = os.Rename(src, dst)
		}
	}
	if _, err := os.Stat(l.filePath); err == nil {
		if err := os.Rename(l.filePath, fmt.Sprintf("%s.1", l.filePath)); err != nil {
			return err
		}
	}
	return nil
}

// Query 按条件倒序（最新优先）查询最近审计记录，自动跨当前文件与轮转历史文件读取。
func (l *AuditLogger) Query(q AuditQuery) ([]AuditEntry, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = 100
	}
	if limit > 1000 {
		limit = 1000
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	files := make([]string, 0, l.maxBackups+1)
	files = append(files, l.filePath)
	for i := 1; i <= l.maxBackups; i++ {
		files = append(files, fmt.Sprintf("%s.%d", l.filePath, i))
	}

	results := make([]AuditEntry, 0, limit)
	for _, fp := range files {
		entries, err := readAuditFile(fp)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		for i := len(entries) - 1; i >= 0; i-- {
			e := entries[i]
			if !matchAuditQuery(e, q) {
				continue
			}
			results = append(results, e)
			if len(results) >= limit {
				return results, nil
			}
		}
	}
	return results, nil
}

func readAuditFile(fp string) ([]AuditEntry, error) {
	f, err := os.Open(fp)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var list []AuditEntry
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e AuditEntry
		if err := json.Unmarshal([]byte(line), &e); err == nil {
			list = append(list, e)
		}
	}
	return list, sc.Err()
}

func matchAuditQuery(e AuditEntry, q AuditQuery) bool {
	if q.TokenID != "" && e.TokenID != q.TokenID {
		return false
	}
	if q.VaultID != "" && e.VaultID != q.VaultID {
		return false
	}
	if q.Action != "" && e.Action != q.Action {
		return false
	}
	if q.Outcome != "" && e.Outcome != q.Outcome {
		return false
	}
	if q.Channel != "" && e.Channel != q.Channel {
		return false
	}
	if q.Since != nil || q.Until != nil {
		ts, err := time.Parse(time.RFC3339Nano, e.TS)
		if err != nil {
			ts, err = time.Parse(time.RFC3339, e.TS)
			if err != nil {
				return false
			}
		}
		if q.Since != nil && ts.Before(*q.Since) {
			return false
		}
		if q.Until != nil && ts.After(*q.Until) {
			return false
		}
	}
	return true
}

func sanitizeAuditEntry(e AuditEntry) AuditEntry {
	e.RequestID = scrubSecrets(e.RequestID)
	e.Action = scrubSecrets(e.Action)
	e.Path = scrubSecrets(e.Path)
	e.Reason = scrubSecrets(e.Reason)
	if len(e.Reason) > maxReasonLen {
		e.Reason = e.Reason[:maxReasonLen]
	}
	return e
}

func scrubSecrets(s string) string {
	if s == "" {
		return s
	}
	return reSecretToken.ReplaceAllString(s, "[REDACTED_TOKEN]")
}
