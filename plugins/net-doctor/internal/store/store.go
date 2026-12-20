package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

const maxHistoryItems = 50

// Store persists baselines and recent diagnostic reports atomically under stateDir.
type Store struct {
	mu       sync.RWMutex
	dir      string
	baseline model.BaselineState
	history  []model.DiagnoseReport
}

// New initializes a Store and loads any existing state files.
func New(stateDir string) (*Store, error) {
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, err
	}
	s := &Store{
		dir: stateDir,
		baseline: model.BaselineState{
			GatewayMACs:      make(map[string]string),
			CertFingerprints: make(map[string]model.CertBaseline),
		},
	}
	_ = s.loadJSON(filepath.Join(stateDir, "baselines.json"), &s.baseline)
	if s.baseline.GatewayMACs == nil {
		s.baseline.GatewayMACs = make(map[string]string)
	}
	if s.baseline.CertFingerprints == nil {
		s.baseline.CertFingerprints = make(map[string]model.CertBaseline)
	}
	_ = s.loadJSON(filepath.Join(stateDir, "history.json"), &s.history)
	return s, nil
}

// GetBaseline returns a copy of the saved baseline state.
func (s *Store) GetBaseline() model.BaselineState {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := model.BaselineState{
		UpdatedAt:        s.baseline.UpdatedAt,
		GatewayMACs:      make(map[string]string, len(s.baseline.GatewayMACs)),
		CertFingerprints: make(map[string]model.CertBaseline, len(s.baseline.CertFingerprints)),
	}
	for k, v := range s.baseline.GatewayMACs {
		cp.GatewayMACs[k] = v
	}
	for k, v := range s.baseline.CertFingerprints {
		cp.CertFingerprints[k] = v
	}
	return cp
}

// UpdateGatewayBaseline saves a trusted gateway IP->MAC mapping.
func (s *Store) UpdateGatewayBaseline(ip, mac string) error {
	if ip == "" || mac == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.baseline.GatewayMACs[ip] = mac
	s.baseline.UpdatedAt = time.Now()
	return s.writeAtomic(filepath.Join(s.dir, "baselines.json"), s.baseline)
}

// UpdateCertBaseline saves a verified TLS certificate fingerprint baseline for a host.
func (s *Store) UpdateCertBaseline(host, issuer, fp string) error {
	if host == "" || fp == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	prev, ok := s.baseline.CertFingerprints[host]
	first := now
	if ok && !prev.FirstSeenAt.IsZero() {
		first = prev.FirstSeenAt
	}
	s.baseline.CertFingerprints[host] = model.CertBaseline{
		Host:              host,
		Issuer:            issuer,
		SHA256Fingerprint: fp,
		FirstSeenAt:       first,
		LastSeenAt:        now,
	}
	s.baseline.UpdatedAt = now
	return s.writeAtomic(filepath.Join(s.dir, "baselines.json"), s.baseline)
}

// ResetBaseline clears stored gateway and certificate baselines.
func (s *Store) ResetBaseline() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.baseline = model.BaselineState{
		UpdatedAt:        time.Now(),
		GatewayMACs:      make(map[string]string),
		CertFingerprints: make(map[string]model.CertBaseline),
	}
	return s.writeAtomic(filepath.Join(s.dir, "baselines.json"), s.baseline)
}

// AppendReport persists a completed report to the ring history.
func (s *Store) AppendReport(rep model.DiagnoseReport) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.history = append([]model.DiagnoseReport{rep}, s.history...)
	if len(s.history) > maxHistoryItems {
		s.history = s.history[:maxHistoryItems]
	}
	return s.writeAtomic(filepath.Join(s.dir, "history.json"), s.history)
}

// History returns recent diagnostic reports (newest first).
func (s *Store) History(limit int) []model.DiagnoseReport {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if limit <= 0 || limit > len(s.history) {
		limit = len(s.history)
	}
	out := make([]model.DiagnoseReport, limit)
	copy(out, s.history[:limit])
	return out
}

func (s *Store) loadJSON(path string, dst any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, dst)
}

func (s *Store) writeAtomic(path string, val any) error {
	data, err := json.MarshalIndent(val, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
