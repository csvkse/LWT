package store

import (
	"bufio"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/remote-build/internal/model"
)

// Store persists hosts, projects, jobs, baselines, and append-only NDJSON event logs in stateDir.
type Store struct {
	mu       sync.RWMutex
	stateDir string
	key      []byte

	hosts     map[string]model.HostConfig
	projects  map[string]model.ProjectConfig
	jobs      map[string]model.BuildJob
	baselines map[string]model.BaselineStats
}

// New initializes storage directories, loads or creates an AES-256 master key (0600), and reads state.
func New(stateDir string) (*Store, error) {
	dirs := []string{
		stateDir,
		filepath.Join(stateDir, "jobs"),
		filepath.Join(stateDir, "logs"),
		filepath.Join(stateDir, "artifacts"),
		filepath.Join(stateDir, "audits"),
	}
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return nil, err
		}
	}

	key, err := loadOrCreateKey(filepath.Join(stateDir, ".master.key"))
	if err != nil {
		return nil, err
	}

	s := &Store{
		stateDir:  stateDir,
		key:       key,
		hosts:     make(map[string]model.HostConfig),
		projects:  make(map[string]model.ProjectConfig),
		jobs:      make(map[string]model.BuildJob),
		baselines: make(map[string]model.BaselineStats),
	}
	_ = s.loadHosts()
	_ = s.loadJSON(s.projectsPath(), &s.projects)
	_ = s.loadJSON(s.baselinesPath(), &s.baselines)

	entries, _ := os.ReadDir(filepath.Join(stateDir, "jobs"))
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".json" {
			continue
		}
		var j model.BuildJob
		if err := s.loadJSON(filepath.Join(stateDir, "jobs", e.Name()), &j); err == nil && j.ID != "" {
			s.jobs[j.ID] = j
		}
	}
	return s, nil
}

func (s *Store) StateDir() string      { return s.stateDir }
func (s *Store) hostsPath() string     { return filepath.Join(s.stateDir, "hosts.json") }
func (s *Store) projectsPath() string  { return filepath.Join(s.stateDir, "projects.json") }
func (s *Store) baselinesPath() string { return filepath.Join(s.stateDir, "baselines.json") }
func (s *Store) jobPath(id string) string {
	return filepath.Join(s.stateDir, "jobs", sanitize(id)+".json")
}
func (s *Store) logPath(id string) string {
	return filepath.Join(s.stateDir, "logs", sanitize(id)+".ndjson")
}

// --- Build Audits (audits/<jobId>.json) ---

// validateJobIDForAudit rejects empty IDs, traversal segments, separators and
// unexpected characters before any path is derived from caller-supplied input.
func validateJobIDForAudit(jobID string) error {
	if jobID == "" {
		return fmt.Errorf("无效的 jobId: 不能为空")
	}
	if len(jobID) > 128 {
		return fmt.Errorf("无效的 jobId: 长度超限")
	}
	if jobID == "." || jobID == ".." || strings.Contains(jobID, "..") {
		return fmt.Errorf("无效的 jobId: 禁止路径穿越")
	}
	for i := 0; i < len(jobID); i++ {
		c := jobID[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.'
		if !ok {
			return fmt.Errorf("无效的 jobId: 包含非法字符")
		}
	}
	return nil
}

func (s *Store) auditDir() string { return filepath.Join(s.stateDir, "audits") }

func (s *Store) auditPath(jobID string) (string, error) {
	if err := validateJobIDForAudit(jobID); err != nil {
		return "", err
	}
	base := s.auditDir()
	p := filepath.Join(base, jobID+".json")
	if filepath.Dir(p) != filepath.Clean(base) {
		return "", fmt.Errorf("无效的 jobId: 路径越界")
	}
	return p, nil
}

// SaveBuildAudit atomically writes one audit record to audits/<jobId>.json (0600).
func (s *Store) SaveBuildAudit(rec *model.BuildAuditRecord) error {
	if rec == nil {
		return fmt.Errorf("审计记录不能为空")
	}
	path, err := s.auditPath(rec.JobID)
	if err != nil {
		return err
	}
	if rec.SchemaVersion == 0 {
		rec.SchemaVersion = 1
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(s.auditDir(), 0o700); err != nil {
		return err
	}
	return s.saveJSON(path, rec)
}

// LoadBuildAudit reads audits/<jobId>.json.
func (s *Store) LoadBuildAudit(jobID string) (*model.BuildAuditRecord, error) {
	path, err := s.auditPath(jobID)
	if err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var rec model.BuildAuditRecord
	if err := s.loadJSON(path, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

// ListBuildAudits scans audits/*.json and returns records newest-first.
// Corrupt files are skipped so one bad audit never breaks listings.
func (s *Store) ListBuildAudits(limit int) []model.BuildAuditRecord {
	entries, err := os.ReadDir(s.auditDir())
	if err != nil {
		return nil
	}
	type item struct {
		rec  model.BuildAuditRecord
		when time.Time
	}
	items := make([]item, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".json" {
			continue
		}
		var rec model.BuildAuditRecord
		if err := s.loadJSON(filepath.Join(s.auditDir(), e.Name()), &rec); err != nil {
			continue
		}
		when := time.Time{}
		if rec.FinishedAt != nil {
			when = *rec.FinishedAt
		} else if rec.StartedAt != nil {
			when = *rec.StartedAt
		} else if info, err := e.Info(); err == nil {
			when = info.ModTime()
		}
		items = append(items, item{rec: rec, when: when})
	}
	sort.Slice(items, func(i, j int) bool {
		if !items[i].when.Equal(items[j].when) {
			return items[i].when.After(items[j].when)
		}
		return items[i].rec.JobID > items[j].rec.JobID
	})
	out := make([]model.BuildAuditRecord, 0, len(items))
	for _, it := range items {
		out = append(out, it.rec)
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// CleanupBuildAudits enforces retention: it always keeps the newest keepLastN
// records (when keepLastN > 0) and removes records older than maxAgeDays when
// maxAgeDays > 0. Returns the number of removed audit files.
func (s *Store) CleanupBuildAudits(keepLastN int, maxAgeDays int) (int, error) {
	if keepLastN <= 0 && maxAgeDays <= 0 {
		return 0, nil
	}
	entries, err := os.ReadDir(s.auditDir())
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	type item struct {
		name string
		when time.Time
	}
	items := make([]item, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".json" {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		when := info.ModTime()
		var rec model.BuildAuditRecord
		if err := s.loadJSON(filepath.Join(s.auditDir(), e.Name()), &rec); err == nil {
			if rec.FinishedAt != nil {
				when = *rec.FinishedAt
			} else if rec.StartedAt != nil {
				when = *rec.StartedAt
			}
		}
		items = append(items, item{name: e.Name(), when: when})
	}
	sort.Slice(items, func(i, j int) bool {
		if !items[i].when.Equal(items[j].when) {
			return items[i].when.After(items[j].when)
		}
		return items[i].name > items[j].name
	})
	cutoff := time.Time{}
	if maxAgeDays > 0 {
		cutoff = time.Now().UTC().Add(-time.Duration(maxAgeDays) * 24 * time.Hour)
	}
	removed := 0
	var firstErr error
	for idx, it := range items {
		if keepLastN > 0 && idx < keepLastN {
			continue
		}
		if maxAgeDays > 0 && it.when.After(cutoff) {
			continue
		}
		if maxAgeDays <= 0 && keepLastN <= 0 {
			continue
		}
		if err := os.Remove(filepath.Join(s.auditDir(), it.name)); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		removed++
	}
	return removed, firstErr
}

// DeleteBuildAudit deletes one audit record if present.
func (s *Store) DeleteBuildAudit(jobID string) bool {
	path, err := s.auditPath(jobID)
	if err != nil {
		return false
	}
	if err := os.Remove(path); err != nil {
		return false
	}
	return true
}

// --- Secret encryption (AES-256-GCM) ---

func loadOrCreateKey(path string) ([]byte, error) {
	if data, err := os.ReadFile(path); err == nil && len(data) == 32 {
		return data, nil
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, key, 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

func (s *Store) EncryptSecret(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	ct := gcm.Seal(nonce, nonce, []byte(plain), nil)
	return base64.StdEncoding.EncodeToString(ct), nil
}

func (s *Store) DecryptSecret(enc string) (string, error) {
	if enc == "" {
		return "", nil
	}
	raw, err := base64.StdEncoding.DecodeString(enc)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	ns := gcm.NonceSize()
	if len(raw) < ns {
		return "", fmt.Errorf("密文长度无效")
	}
	plain, err := gcm.Open(nil, raw[:ns], raw[ns:], nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

// --- Hosts ---

type persistedHost struct {
	model.HostConfig
	EncryptedSecret string `json:"encryptedSecret,omitempty"`
}

func (s *Store) loadHosts() error {
	raw := make(map[string]persistedHost)
	if err := s.loadJSON(s.hostsPath(), &raw); err != nil {
		return err
	}
	for id, ph := range raw {
		h := ph.HostConfig
		h.EncryptedSecret = ph.EncryptedSecret
		h.HasStoredSecret = h.EncryptedSecret != ""
		s.hosts[id] = h
	}
	return nil
}

func (s *Store) saveHostsLocked() error {
	raw := make(map[string]persistedHost, len(s.hosts))
	for id, h := range s.hosts {
		raw[id] = persistedHost{
			HostConfig:      h,
			EncryptedSecret: h.EncryptedSecret,
		}
	}
	return s.saveJSON(s.hostsPath(), raw)
}

func (s *Store) ListHosts() []model.HostConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.HostConfig, 0, len(s.hosts))
	for _, h := range s.hosts {
		h.HasStoredSecret = h.EncryptedSecret != ""
		out = append(out, h)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (s *Store) GetHost(id string) (model.HostConfig, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	h, ok := s.hosts[id]
	if ok {
		h.HasStoredSecret = h.EncryptedSecret != ""
	}
	return h, ok
}

func (s *Store) UpsertHost(h model.HostConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	if prev, ok := s.hosts[h.ID]; ok {
		if h.CreatedAt.IsZero() {
			h.CreatedAt = prev.CreatedAt
		}
		if h.EncryptedSecret == "" {
			h.EncryptedSecret = prev.EncryptedSecret
		}
	} else {
		h.CreatedAt = now
	}
	h.UpdatedAt = now
	h.HasStoredSecret = h.EncryptedSecret != ""
	s.hosts[h.ID] = h
	return s.saveHostsLocked()
}

func (s *Store) DeleteHost(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.hosts[id]; !ok {
		return false
	}
	delete(s.hosts, id)
	_ = s.saveHostsLocked()
	return true
}

// --- Projects ---

func (s *Store) ListProjects() []model.ProjectConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.ProjectConfig, 0, len(s.projects))
	for _, p := range s.projects {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (s *Store) GetProject(id string) (model.ProjectConfig, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	p, ok := s.projects[id]
	return p, ok
}

func (s *Store) UpsertProject(p model.ProjectConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	if prev, ok := s.projects[p.ID]; ok && p.CreatedAt.IsZero() {
		p.CreatedAt = prev.CreatedAt
	} else if p.CreatedAt.IsZero() {
		p.CreatedAt = now
	}
	p.UpdatedAt = now
	s.projects[p.ID] = p
	return s.saveJSON(s.projectsPath(), s.projects)
}

func (s *Store) DeleteProject(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.projects[id]; !ok {
		return false
	}
	delete(s.projects, id)
	_ = s.saveJSON(s.projectsPath(), s.projects)
	return true
}

// --- Jobs ---

func (s *Store) ListJobs(projectID string, limit int) []model.BuildJob {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.BuildJob, 0, len(s.jobs))
	for _, j := range s.jobs {
		if projectID != "" && j.ProjectID != projectID {
			continue
		}
		out = append(out, j)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

func (s *Store) GetJob(id string) (model.BuildJob, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	j, ok := s.jobs[id]
	return j, ok
}

func (s *Store) SaveJob(j model.BuildJob) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.jobs[j.ID] = j
	return s.saveJSON(s.jobPath(j.ID), j)
}

func (s *Store) AppendEvent(jobID string, ev model.BuildEvent) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	f, err := os.OpenFile(s.logPath(jobID), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	_, err = f.Write(data)
	return err
}

func (s *Store) ReadEventsAfter(jobID string, afterSeq int64, maxEvents int) []model.BuildEvent {
	s.mu.RLock()
	p := s.logPath(jobID)
	s.mu.RUnlock()

	f, err := os.Open(p)
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []model.BuildEvent
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		var ev model.BuildEvent
		if err := json.Unmarshal(sc.Bytes(), &ev); err != nil {
			continue
		}
		if ev.Seq > afterSeq {
			out = append(out, ev)
			if maxEvents > 0 && len(out) >= maxEvents {
				break
			}
		}
	}
	return out
}

// --- Baselines ---

func (s *Store) ListBaselines() []model.BaselineStats {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.BaselineStats, 0, len(s.baselines))
	for _, b := range s.baselines {
		out = append(out, b)
	}
	return out
}

func (s *Store) GetBaseline(projectID string) model.BaselineStats {
	s.mu.RLock()
	defer s.mu.RUnlock()
	b, ok := s.baselines[projectID]
	if !ok {
		return model.BaselineStats{ProjectID: projectID}
	}
	return b
}

func (s *Store) RecordBuildOutcome(projectID, state string, durationMs int64, warnings int) (recoveredFrom int, regression bool, baseline model.BaselineStats) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	b, ok := s.baselines[projectID]
	if !ok {
		b = model.BaselineStats{ProjectID: projectID}
	}
	prevFailures := b.ConsecutiveFailures
	prevMedian := b.MedianDurationMs
	switch state {
	case model.StateSucceeded:
		if prevFailures > 0 {
			recoveredFrom = prevFailures
		}
		b.ConsecutiveFailures = 0
		b.SuccessCount++
		b.LastSuccessAt = &now
		if prevMedian > 0 && durationMs > 0 && float64(durationMs) > float64(prevMedian)*2.0 && b.SuccessCount >= 3 {
			regression = true
		}
		b.RecentDurationsMs = append(b.RecentDurationsMs, durationMs)
		if len(b.RecentDurationsMs) > 10 {
			b.RecentDurationsMs = b.RecentDurationsMs[len(b.RecentDurationsMs)-10:]
		}
		cp := make([]int64, len(b.RecentDurationsMs))
		copy(cp, b.RecentDurationsMs)
		sort.Slice(cp, func(i, j int) bool { return cp[i] < cp[j] })
		b.MedianDurationMs = cp[len(cp)/2]
		b.MedianWarnings = warnings
	case model.StateFailed, model.StateTimedOut:
		b.ConsecutiveFailures++
		b.LastFailureAt = &now
	}
	b.LastState = state
	b.UpdatedAt = now
	s.baselines[projectID] = b
	_ = s.saveJSON(s.baselinesPath(), s.baselines)
	return recoveredFrom, regression, b
}

// --- JSON helpers (atomic write) ---

func (s *Store) loadJSON(path string, target any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, target)
}

func (s *Store) saveJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func sanitize(id string) string {
	out := make([]byte, 0, len(id))
	for i := 0; i < len(id); i++ {
		c := id[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			out = append(out, c)
		} else {
			out = append(out, '_')
		}
	}
	if len(out) == 0 {
		return "default"
	}
	return string(out)
}
