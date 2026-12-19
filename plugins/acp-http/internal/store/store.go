package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"linuxwebtool.local/acp-http/internal/model"
)

const maxAuditEvents = 200

type persistedState struct {
	Config model.Config       `json:"config"`
	Audit  []model.AuditEvent `json:"audit"`
}

// Store persists config/audit separately from 0600 secrets.json.
type Store struct {
	mu          sync.RWMutex
	stateDir    string
	statePath   string
	secretsPath string
	state       persistedState
	secrets     model.Secrets
}

func New(stateDir string) (*Store, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	s := &Store{
		stateDir:    stateDir,
		statePath:   filepath.Join(stateDir, "state.json"),
		secretsPath: filepath.Join(stateDir, "secrets.json"),
		state: persistedState{
			Config: model.DefaultConfig(),
			Audit:  []model.AuditEvent{},
		},
	}
	if err := s.loadState(); err != nil {
		return nil, err
	}
	if err := s.loadOrCreateSecrets(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) loadState() error {
	raw, err := os.ReadFile(s.statePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s.saveStateLocked()
		}
		return err
	}
	var st persistedState
	if err := json.Unmarshal(raw, &st); err != nil {
		return err
	}
	if st.Config.RequestTimeoutSeconds <= 0 {
		st.Config = model.DefaultConfig()
	}
	if st.Config.MaxResponseBytes <= 0 {
		st.Config.MaxResponseBytes = 8 * 1024 * 1024
	}
	if st.Audit == nil {
		st.Audit = []model.AuditEvent{}
	}
	s.state = st
	return nil
}

func (s *Store) loadOrCreateSecrets() error {
	raw, err := os.ReadFile(s.secretsPath)
	if err == nil {
		var sec model.Secrets
		if err := json.Unmarshal(raw, &sec); err == nil && sec.BearerToken != "" {
			s.secrets = sec
			return nil
		}
	}
	return s.RotateTokenLocked()
}

func (s *Store) saveStateLocked() error {
	return writeAtomic(s.statePath, s.state, 0o600)
}

func (s *Store) RotateTokenLocked() error {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return err
	}
	s.secrets = model.Secrets{
		BearerToken: "lwt_acp_" + hex.EncodeToString(buf),
		RotatedAt:   time.Now().UTC(),
	}
	return writeAtomic(s.secretsPath, s.secrets, 0o600)
}

func (s *Store) RotateToken() (model.Secrets, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.RotateTokenLocked(); err != nil {
		return model.Secrets{}, err
	}
	return s.secrets, nil
}

func (s *Store) GetSecrets() model.Secrets {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.secrets
}

func (s *Store) GetConfig() model.Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state.Config
}

func (s *Store) SetConfig(cfg model.Config) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state.Config = cfg
	return s.saveStateLocked()
}

func (s *Store) RecordAudit(ev model.AuditEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ev.At.IsZero() {
		ev.At = time.Now().UTC()
	}
	s.state.Audit = append(s.state.Audit, ev)
	if len(s.state.Audit) > maxAuditEvents {
		s.state.Audit = s.state.Audit[len(s.state.Audit)-maxAuditEvents:]
	}
	_ = s.saveStateLocked()
}

func (s *Store) ListAudit() []model.AuditEvent {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.AuditEvent, len(s.state.Audit))
	copy(out, s.state.Audit)
	return out
}

func writeAtomic(path string, value any, mode os.FileMode) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
