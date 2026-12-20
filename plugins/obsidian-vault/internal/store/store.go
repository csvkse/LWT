package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"

	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
)

const (
	vaultsFileName   = "vaults.json"
	settingsFileName = "settings.json"
)

// Store 管理 LWT_VOLUME_DIR 下的持久化配置（Vault 列表默认空）。
type Store struct {
	mu       sync.RWMutex
	dir      string
	vaults   []model.Vault
	settings model.AppSettings
	prefs    model.UserPreferences
}

func New(stateDir string) (*Store, error) {
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, err
	}
	s := &Store{
		dir:    stateDir,
		vaults: []model.Vault{},
		settings: model.AppSettings{
			DefaultFolderNoteOrder: []string{"same-name", "index", "external"},
			HideBoundFolderNotes:   true,
		},
		prefs: DefaultPreferences(),
	}
	_ = s.load()
	s.loadPreferences()
	return s, nil
}

func (s *Store) load() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if raw, err := os.ReadFile(filepath.Join(s.dir, vaultsFileName)); err == nil {
		var list []model.Vault
		if json.Unmarshal(raw, &list) == nil && list != nil {
			s.vaults = list
		}
	}
	if raw, err := os.ReadFile(filepath.Join(s.dir, settingsFileName)); err == nil {
		var cfg model.AppSettings
		if json.Unmarshal(raw, &cfg) == nil {
			if len(cfg.DefaultFolderNoteOrder) > 0 {
				s.settings.DefaultFolderNoteOrder = cfg.DefaultFolderNoteOrder
			}
			s.settings.HideBoundFolderNotes = cfg.HideBoundFolderNotes
			s.settings.ExtraIgnoreDirs = cfg.ExtraIgnoreDirs
		}
	}
	return nil
}

func (s *Store) Dir() string {
	return s.dir
}

func (s *Store) ListVaults() []model.Vault {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.Vault, len(s.vaults))
	copy(out, s.vaults)
	return out
}

func (s *Store) GetVault(id string) (model.Vault, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, v := range s.vaults {
		if v.ID == id {
			return v, true
		}
	}
	return model.Vault{}, false
}

func (s *Store) UpsertVault(v model.Vault) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	updated := false
	for i := range s.vaults {
		if s.vaults[i].ID == v.ID {
			s.vaults[i] = v
			updated = true
			break
		}
	}
	if !updated {
		s.vaults = append(s.vaults, v)
	}
	return s.persistVaultsLocked()
}

func (s *Store) DeleteVault(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i := range s.vaults {
		if s.vaults[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false
	}
	s.vaults = append(s.vaults[:idx], s.vaults[idx+1:]...)
	_ = s.persistVaultsLocked()
	return true
}

func (s *Store) GetSettings() model.AppSettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.settings
}

func (s *Store) SaveSettings(next model.AppSettings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(next.DefaultFolderNoteOrder) == 0 {
		next.DefaultFolderNoteOrder = []string{"same-name", "index", "external"}
	}
	s.settings = next
	data, err := json.MarshalIndent(s.settings, "", "  ")
	if err != nil {
		return err
	}
	return security.WriteFileAtomic(filepath.Join(s.dir, settingsFileName), data, 0o644)
}

func (s *Store) persistVaultsLocked() error {
	data, err := json.MarshalIndent(s.vaults, "", "  ")
	if err != nil {
		return err
	}
	return security.WriteFileAtomic(filepath.Join(s.dir, vaultsFileName), data, 0o644)
}
