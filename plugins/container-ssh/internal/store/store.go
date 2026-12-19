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

	"linuxwebtool.local/container-ssh/internal/model"
)

const maxAuditEvents = 200

type persistedState struct {
	Config model.Config          `json:"config"`
	Keys   []model.AuthorizedKey `json:"keys"`
	Audit  []model.AuditEvent    `json:"audit"`
}

// Store persists plugin configuration, authorized keys, and audit logs atomically.
type Store struct {
	mu       sync.RWMutex
	stateDir string
	path     string
	state    persistedState
}

func New(stateDir string) (*Store, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	s := &Store{
		stateDir: stateDir,
		path:     filepath.Join(stateDir, "state.json"),
		state: persistedState{
			Config: model.DefaultConfig(),
			Keys:   []model.AuthorizedKey{},
			Audit:  []model.AuditEvent{},
		},
	}
	if err := s.load(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) StateDir() string { return s.stateDir }

func (s *Store) load() error {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s.saveLocked()
		}
		return fmt.Errorf("read state: %w", err)
	}
	var st persistedState
	if err := json.Unmarshal(raw, &st); err != nil {
		return fmt.Errorf("parse state: %w", err)
	}
	if st.Config.Port == 0 {
		st.Config = model.DefaultConfig()
	}
	if st.Keys == nil {
		st.Keys = []model.AuthorizedKey{}
	}
	if st.Audit == nil {
		st.Audit = []model.AuditEvent{}
	}
	s.state = st
	return nil
}

func (s *Store) saveLocked() error {
	data, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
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
	return s.saveLocked()
}

func (s *Store) ListKeys() []model.AuthorizedKey {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.AuthorizedKey, len(s.state.Keys))
	copy(out, s.state.Keys)
	return out
}

func (s *Store) AddKey(entry model.AuthorizedKey) (model.AuthorizedKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, existing := range s.state.Keys {
		if existing.PublicKey == entry.PublicKey {
			return existing, fmt.Errorf("public key already exists (id=%s)", existing.ID)
		}
	}
	if entry.ID == "" {
		entry.ID = randomID("key")
	}
	if entry.AddedAt.IsZero() {
		entry.AddedAt = time.Now().UTC()
	}
	s.state.Keys = append(s.state.Keys, entry)
	if err := s.saveLocked(); err != nil {
		return model.AuthorizedKey{}, err
	}
	return entry, nil
}

func (s *Store) DeleteKey(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, k := range s.state.Keys {
		if k.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false, nil
	}
	s.state.Keys = append(s.state.Keys[:idx], s.state.Keys[idx+1:]...)
	if err := s.saveLocked(); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Store) RecordAudit(action, detail string, success bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state.Audit = append(s.state.Audit, model.AuditEvent{
		At:      time.Now().UTC(),
		Action:  action,
		Detail:  detail,
		Success: success,
	})
	if len(s.state.Audit) > maxAuditEvents {
		s.state.Audit = s.state.Audit[len(s.state.Audit)-maxAuditEvents:]
	}
	_ = s.saveLocked()
}

func (s *Store) ListAudit() []model.AuditEvent {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.AuditEvent, len(s.state.Audit))
	copy(out, s.state.Audit)
	return out
}

func randomID(prefix string) string {
	buf := make([]byte, 6)
	_, _ = rand.Read(buf)
	return fmt.Sprintf("%s-%s", prefix, hex.EncodeToString(buf))
}
