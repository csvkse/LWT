package store

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"

	"linuxwebtool.local/system-cleaner/internal/model"
)

// Store persists rule overrides, latest scan report, and audit logs under stateDir.
type Store struct {
	mu           sync.Mutex
	stateDir     string
	rulesPath    string
	scanPath     string
	auditPath    string
	monitorPath  string
	latestScan   *model.ScanReport
}

// New initializes the file-backed Store.
func New(stateDir string) (*Store, error) {
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, err
	}
	s := &Store{
		stateDir:    stateDir,
		rulesPath:   filepath.Join(stateDir, "rules.custom.json"),
		scanPath:    filepath.Join(stateDir, "latest-scan.json"),
		auditPath:   filepath.Join(stateDir, "audit.jsonl"),
		monitorPath: filepath.Join(stateDir, "monitor.json"),
	}
	if data, err := os.ReadFile(s.scanPath); err == nil {
		var rep model.ScanReport
		if json.Unmarshal(data, &rep) == nil {
			s.latestScan = &rep
		}
	}
	return s, nil
}

// LoadRuleOverrides reads persisted rule overrides.
func (s *Store) LoadRuleOverrides() []model.RuleOverride {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := os.ReadFile(s.rulesPath)
	if err != nil {
		return nil
	}
	var ov []model.RuleOverride
	if json.Unmarshal(data, &ov) != nil {
		return nil
	}
	return ov
}

// SaveRuleOverrides atomically persists user rule overrides.
func (s *Store) SaveRuleOverrides(ov []model.RuleOverride) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return atomicWriteJSON(s.rulesPath, ov)
}

// SaveScan persists the latest scan report.
func (s *Store) SaveScan(rep model.ScanReport) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := rep
	s.latestScan = &cp
	return atomicWriteJSON(s.scanPath, rep)
}

// LatestScan returns the most recent persisted scan report.
func (s *Store) LatestScan() (*model.ScanReport, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.latestScan == nil {
		return nil, false
	}
	cp := *s.latestScan
	return &cp, true
}

// AppendAudit appends one AuditEntry to audit.jsonl.
func (s *Store) AppendAudit(entry model.AuditEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(s.auditPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(data, '\n'))
	return err
}

// ListAudits returns the latest limit audit entries (newest first).
func (s *Store) ListAudits(limit int) []model.AuditEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 {
		limit = 50
	}
	f, err := os.Open(s.auditPath)
	if err != nil {
		return nil
	}
	defer f.Close()
	var all []model.AuditEntry
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64<<10), 2<<20)
	for sc.Scan() {
		var e model.AuditEntry
		if json.Unmarshal(sc.Bytes(), &e) == nil {
			all = append(all, e)
		}
	}
	// Reverse newest first and cap to limit.
	out := make([]model.AuditEntry, 0, min(limit, len(all)))
	for i := len(all) - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, all[i])
	}
	return out
}

// LoadMonitorConfig loads monitor.json if present.
func (s *Store) LoadMonitorConfig() (model.MonitorConfig, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := os.ReadFile(s.monitorPath)
	if err != nil {
		return model.MonitorConfig{}, false
	}
	var cfg model.MonitorConfig
	if json.Unmarshal(data, &cfg) != nil {
		return model.MonitorConfig{}, false
	}
	return cfg, true
}

// SaveMonitorConfig atomically persists monitor.json.
func (s *Store) SaveMonitorConfig(cfg model.MonitorConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return atomicWriteJSON(s.monitorPath, cfg)
}

func atomicWriteJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
