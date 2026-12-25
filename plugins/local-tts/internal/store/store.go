// Package store persists config.json (0600) and secrets.json (0600) under the
// plugin state directory. Writes are atomic (temp file + fsync + rename) and
// the state directory itself is kept at 0700.
package store

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
)

// Store is a concurrency-safe file-backed state store.
type Store struct {
	dir string
	mu  sync.Mutex
}

// New creates the state directory layout and returns a Store.
func New(dir string) (*Store, error) {
	if dir == "" {
		return nil, errors.New("state directory must not be empty")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	for _, sub := range []string{"", "models", "kokoro", "kokoro/models", "cache", "tmp"} {
		if err := os.MkdirAll(filepath.Join(abs, sub), 0o700); err != nil {
			return nil, err
		}
	}
	_ = os.Chmod(abs, 0o700)
	return &Store{dir: abs}, nil
}

// Dir returns the absolute state directory.
func (s *Store) Dir() string { return s.dir }

// ModelsDir returns the managed Piper model directory.
func (s *Store) ModelsDir() string { return filepath.Join(s.dir, "models") }

// KokoroModelsDir returns the managed Kokoro model directory.
func (s *Store) KokoroModelsDir() string { return filepath.Join(s.dir, "kokoro", "models") }

// CacheDir returns the audio cache directory.
func (s *Store) CacheDir() string { return filepath.Join(s.dir, "cache") }

// TmpDir returns the scratch directory for subprocess output.
func (s *Store) TmpDir() string { return filepath.Join(s.dir, "tmp") }

func (s *Store) configPath() string      { return filepath.Join(s.dir, "config.json") }
func (s *Store) secretsPath() string     { return filepath.Join(s.dir, "secrets.json") }
func (s *Store) modelsStatePath() string { return filepath.Join(s.dir, "models_state.json") }

// LoadConfig reads config.json into dst; a missing file leaves dst untouched.
func (s *Store) LoadConfig(dst any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.configPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if len(raw) > 256*1024 {
		return errors.New("config file too large")
	}
	return json.Unmarshal(raw, dst)
}

// SaveConfig writes config.json atomically with mode 0600.
func (s *Store) SaveConfig(v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeJSONAtomic(s.configPath(), v, 0o600)
}

// LoadSecrets reads secrets.json into dst; a missing file leaves dst untouched.
func (s *Store) LoadSecrets(dst any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.secretsPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if len(raw) > 64*1024 {
		return errors.New("secrets file too large")
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return err
	}
	_ = os.Chmod(s.secretsPath(), 0o600)
	return nil
}

// SaveSecrets writes secrets.json atomically with mode 0600.
func (s *Store) SaveSecrets(v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeJSONAtomic(s.secretsPath(), v, 0o600)
}

// LoadModelState reads models_state.json into dst; a missing file leaves dst untouched.
func (s *Store) LoadModelState(dst any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.modelsStatePath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if len(raw) > 64*1024 {
		return errors.New("models state file too large")
	}
	return json.Unmarshal(raw, dst)
}

// SaveModelState writes models_state.json atomically with mode 0600.
func (s *Store) SaveModelState(v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeJSONAtomic(s.modelsStatePath(), v, 0o600)
}

func writeJSONAtomic(target string, v any, perm os.FileMode) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(perm); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}
