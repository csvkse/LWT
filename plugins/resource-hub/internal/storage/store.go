package storage

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"linuxwebtool.local/resource-hub/internal/domain"
)

// Layout holds the separated subdirectories under stateDir.
type Layout struct {
	Root      string
	DBDir     string
	Sources   string
	Indexes   string
	Partial   string
	Downloads string
	Exports   string
	Cache     string
	Adapters  string
}

// EnsureLayout creates all required subdirectories inside stateDir.
func EnsureLayout(stateDir string) (Layout, error) {
	absRoot, err := filepath.Abs(stateDir)
	if err != nil {
		return Layout{}, err
	}
	l := Layout{
		Root:      absRoot,
		DBDir:     filepath.Join(absRoot, "db"),
		Sources:   filepath.Join(absRoot, "sources"),
		Indexes:   filepath.Join(absRoot, "indexes"),
		Partial:   filepath.Join(absRoot, "partial"),
		Downloads: filepath.Join(absRoot, "downloads"),
		Exports:   filepath.Join(absRoot, "exports"),
		Cache:     filepath.Join(absRoot, "cache"),
		Adapters:  filepath.Join(absRoot, "adapters"),
	}
	for _, dir := range []string{l.Root, l.DBDir, l.Sources, l.Indexes, l.Partial, l.Downloads, l.Exports, l.Cache, l.Adapters} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return Layout{}, fmt.Errorf("create state dir %s: %w", dir, err)
		}
	}
	return l, nil
}

// Store provides thread-safe, versioned SQLite persistence inside stateDir.
type Store struct {
	mu     sync.Mutex
	layout Layout
	dbPath string
	db     *sql.DB
}

// Open initializes stateDir layout, opens the pure-Go SQLite database,
// runs versioned SQL migrations, and losslessly imports legacy db/state.json if present.
func Open(stateDir string) (*Store, error) {
	layout, err := EnsureLayout(stateDir)
	if err != nil {
		return nil, err
	}
	dbPath := filepath.Join(layout.DBDir, "resource-hub.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite %s: %w", dbPath, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		`PRAGMA journal_mode=WAL;`,
		`PRAGMA synchronous=NORMAL;`,
		`PRAGMA busy_timeout=5000;`,
		`PRAGMA foreign_keys=ON;`,
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("apply sqlite pragma %q: %w", p, err)
		}
	}

	s := &Store{
		layout: layout,
		dbPath: dbPath,
		db:     db,
	}
	if err := s.runMigrations(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := s.migrateLegacyJSON(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

// Close closes the underlying SQLite database handle.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}
	err := s.db.Close()
	s.db = nil
	return err
}

func (s *Store) Layout() Layout {
	return s.layout
}

func (s *Store) StorageBackend() string {
	return "sqlite"
}

func (s *Store) DBPath() string {
	return s.dbPath
}

func (s *Store) SchemaVersion() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	var v int
	if s.db == nil {
		return 0
	}
	_ = s.db.QueryRow(`SELECT COALESCE(MAX(version), 0) FROM schema_migrations`).Scan(&v)
	return v
}

// Settings operations.
func (s *Store) GetSettings() domain.AppSettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg := domain.DefaultAppSettings()
	if s.db == nil {
		return cfg
	}
	var raw string
	if err := s.db.QueryRow(`SELECT payload FROM settings WHERE id = 1`).Scan(&raw); err == nil && raw != "" {
		_ = json.Unmarshal([]byte(raw), &cfg)
	}
	normalizeSettings(&cfg)
	return cfg
}

func (s *Store) SaveSettings(cfg domain.AppSettings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	normalizeSettings(&cfg)
	raw, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT OR REPLACE INTO settings(id, payload, updated_at) VALUES (1, ?, ?)`,
		string(raw), time.Now().UTC().Format(time.RFC3339Nano))
	return err
}

// Task operations with idempotency and optimistic version control.
func (s *Store) CreateOrGetTask(task *domain.DownloadTask) (*domain.DownloadTask, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return nil, false, err
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	if task.IdempotencyKey != "" {
		var payload string
		err := tx.QueryRow(`SELECT payload FROM tasks WHERE idempotency_key = ? LIMIT 1`, task.IdempotencyKey).Scan(&payload)
		if err == nil {
			var existing domain.DownloadTask
			if uerr := json.Unmarshal([]byte(payload), &existing); uerr == nil {
				_ = tx.Rollback()
				tx = nil
				return &existing, false, nil
			}
		} else if err != sql.ErrNoRows {
			return nil, false, err
		}
	}

	now := time.Now().UTC()
	cp := *task
	cp.Version = 1
	if cp.State == "" {
		cp.State = domain.StateQueued
	}
	cp.CreatedAt = now
	cp.UpdatedAt = now
	raw, err := json.Marshal(&cp)
	if err != nil {
		return nil, false, err
	}
	_, err = tx.Exec(`INSERT INTO tasks(id, version, idempotency_key, source_id, state, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		cp.ID, cp.Version, cp.IdempotencyKey, cp.SourceID, string(cp.State),
		cp.CreatedAt.Format(time.RFC3339Nano), cp.UpdatedAt.Format(time.RFC3339Nano), string(raw))
	if err != nil {
		return nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	tx = nil
	ret := cp
	return &ret, true, nil
}

func (s *Store) GetTask(id string) (*domain.DownloadTask, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, false
	}
	var payload string
	if err := s.db.QueryRow(`SELECT payload FROM tasks WHERE id = ?`, id).Scan(&payload); err != nil {
		return nil, false
	}
	var t domain.DownloadTask
	if err := json.Unmarshal([]byte(payload), &t); err != nil {
		return nil, false
	}
	return &t, true
}

func (s *Store) ListTasks() []domain.DownloadTask {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return []domain.DownloadTask{}
	}
	rows, err := s.db.Query(`SELECT payload FROM tasks ORDER BY created_at DESC`)
	if err != nil {
		return []domain.DownloadTask{}
	}
	defer rows.Close()
	out := make([]domain.DownloadTask, 0)
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			continue
		}
		var t domain.DownloadTask
		if err := json.Unmarshal([]byte(payload), &t); err == nil {
			out = append(out, t)
		}
	}
	return out
}

// UpdateTaskVersioned applies mutate only if task.Version == expectedVersion,
// rejecting stale callbacks from superseded attempts inside a SQLite transaction.
func (s *Store) UpdateTaskVersioned(id string, expectedVersion int64, mutate func(t *domain.DownloadTask) error) (*domain.DownloadTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	var payload string
	var curVer int64
	if err := tx.QueryRow(`SELECT version, payload FROM tasks WHERE id = ?`, id).Scan(&curVer, &payload); err != nil {
		if err == sql.ErrNoRows {
			return nil, domain.ErrNotFound("TASK_NOT_FOUND", "下载任务不存在")
		}
		return nil, err
	}
	if expectedVersion > 0 && curVer != expectedVersion {
		return nil, domain.ErrConflict("STALE_TASK_VERSION", "任务版本已过期，拒绝覆盖最新状态")
	}

	var cp domain.DownloadTask
	if err := json.Unmarshal([]byte(payload), &cp); err != nil {
		return nil, err
	}
	if err := mutate(&cp); err != nil {
		return nil, err
	}
	cp.Version = curVer + 1
	cp.UpdatedAt = time.Now().UTC()

	newRaw, err := json.Marshal(&cp)
	if err != nil {
		return nil, err
	}
	res, err := tx.Exec(`UPDATE tasks SET version = ?, state = ?, updated_at = ?, payload = ? WHERE id = ? AND version = ?`,
		cp.Version, string(cp.State), cp.UpdatedAt.Format(time.RFC3339Nano), string(newRaw), id, curVer)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, domain.ErrConflict("STALE_TASK_VERSION", "任务版本已过期，拒绝覆盖最新状态")
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	tx = nil
	ret := cp
	return &ret, nil
}

// ClaimNextQueuedTask atomically claims a Queued task into Resolving state inside a SQLite transaction.
func (s *Store) ClaimNextQueuedTask(canRunHost func(sourceID string) bool) (*domain.DownloadTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	rows, err := tx.Query(`SELECT payload FROM tasks WHERE state = ? ORDER BY created_at ASC`, string(domain.StateQueued))
	if err != nil {
		return nil, err
	}
	var candidates []domain.DownloadTask
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			continue
		}
		var t domain.DownloadTask
		if err := json.Unmarshal([]byte(payload), &t); err == nil {
			candidates = append(candidates, t)
		}
	}
	_ = rows.Close()

	for _, t := range candidates {
		if canRunHost != nil && !canRunHost(t.SourceID) {
			continue
		}
		oldVer := t.Version
		t.State = domain.StateResolving
		t.Version = oldVer + 1
		t.ErrorCode = ""
		t.ErrorMessage = ""
		t.UpdatedAt = time.Now().UTC()
		raw, err := json.Marshal(&t)
		if err != nil {
			return nil, err
		}
		res, err := tx.Exec(`UPDATE tasks SET version = ?, state = ?, updated_at = ?, payload = ? WHERE id = ? AND version = ?`,
			t.Version, string(t.State), t.UpdatedAt.Format(time.RFC3339Nano), string(raw), t.ID, oldVer)
		if err != nil {
			return nil, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			continue
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		tx = nil
		cp := t
		return &cp, nil
	}
	return nil, nil
}

// DeleteTask removes the task record ONLY; registered files are never deleted.
func (s *Store) DeleteTask(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM tasks WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return domain.ErrNotFound("TASK_NOT_FOUND", "下载任务不存在")
	}
	return nil
}

// File registry operations.
func (s *Store) SaveFile(file domain.StoredFile) (*domain.StoredFile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if file.CreatedAt.IsZero() {
		file.CreatedAt = time.Now().UTC()
	}
	cp := file
	raw, err := json.Marshal(&cp)
	if err != nil {
		return nil, err
	}
	_, err = s.db.Exec(`INSERT OR REPLACE INTO files(id, task_id, kind, sha256, size, created_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		cp.ID, cp.TaskID, cp.Kind, cp.SHA256, cp.Size, cp.CreatedAt.Format(time.RFC3339Nano), string(raw))
	if err != nil {
		return nil, err
	}
	ret := cp
	return &ret, nil
}

func (s *Store) GetFile(id string) (*domain.StoredFile, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, false
	}
	var payload string
	if err := s.db.QueryRow(`SELECT payload FROM files WHERE id = ?`, id).Scan(&payload); err != nil {
		return nil, false
	}
	var f domain.StoredFile
	if err := json.Unmarshal([]byte(payload), &f); err != nil {
		return nil, false
	}
	return &f, true
}

func (s *Store) FindFileBySHA256(sha256hex, kind string) (*domain.StoredFile, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, false
	}
	var payload string
	var err error
	if kind == "" {
		err = s.db.QueryRow(`SELECT payload FROM files WHERE sha256 = ? LIMIT 1`, sha256hex).Scan(&payload)
	} else {
		err = s.db.QueryRow(`SELECT payload FROM files WHERE sha256 = ? AND kind = ? LIMIT 1`, sha256hex, kind).Scan(&payload)
	}
	if err != nil {
		return nil, false
	}
	var f domain.StoredFile
	if err := json.Unmarshal([]byte(payload), &f); err != nil {
		return nil, false
	}
	return &f, true
}

func (s *Store) ListFiles() []domain.StoredFile {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return []domain.StoredFile{}
	}
	rows, err := s.db.Query(`SELECT payload FROM files ORDER BY created_at DESC`)
	if err != nil {
		return []domain.StoredFile{}
	}
	defer rows.Close()
	out := make([]domain.StoredFile, 0)
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			continue
		}
		var f domain.StoredFile
		if err := json.Unmarshal([]byte(payload), &f); err == nil {
			out = append(out, f)
		}
	}
	return out
}

func (s *Store) TotalStoredBytes() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return 0
	}
	var total int64
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(size), 0) FROM files`).Scan(&total)
	return total
}

// Favorites operations (P1).
func (s *Store) ListFavorites() []domain.FavoriteItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return []domain.FavoriteItem{}
	}
	rows, err := s.db.Query(`SELECT payload FROM favorites ORDER BY created_at DESC`)
	if err != nil {
		return []domain.FavoriteItem{}
	}
	defer rows.Close()
	out := make([]domain.FavoriteItem, 0)
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			continue
		}
		var fav domain.FavoriteItem
		if err := json.Unmarshal([]byte(payload), &fav); err == nil {
			out = append(out, fav)
		}
	}
	return out
}

func (s *Store) AddFavorite(fav domain.FavoriteItem) (*domain.FavoriteItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fav.CreatedAt.IsZero() {
		fav.CreatedAt = time.Now().UTC()
	}
	cp := fav
	raw, err := json.Marshal(&cp)
	if err != nil {
		return nil, err
	}
	_, err = s.db.Exec(`INSERT OR REPLACE INTO favorites(id, resource_id, created_at, payload) VALUES (?, ?, ?, ?)`,
		cp.ID, cp.ResourceID, cp.CreatedAt.Format(time.RFC3339Nano), string(raw))
	if err != nil {
		return nil, err
	}
	ret := cp
	return &ret, nil
}

func (s *Store) DeleteFavorite(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM favorites WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return domain.ErrNotFound("FAVORITE_NOT_FOUND", "收藏项不存在")
	}
	return nil
}

// Search history operations (P1).
func (s *Store) AddHistory(entry domain.SearchHistoryEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if entry.CreatedAt.IsZero() {
		entry.CreatedAt = time.Now().UTC()
	}
	raw, err := json.Marshal(&entry)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(`INSERT OR REPLACE INTO history(id, created_at, payload) VALUES (?, ?, ?)`,
		entry.ID, entry.CreatedAt.Format(time.RFC3339Nano), string(raw)); err != nil {
		return err
	}
	// Keep at most 100 latest entries.
	_, _ = s.db.Exec(`DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY created_at DESC LIMIT 100)`)
	return nil
}

func (s *Store) ListHistory() []domain.SearchHistoryEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return []domain.SearchHistoryEntry{}
	}
	rows, err := s.db.Query(`SELECT payload FROM history ORDER BY created_at DESC LIMIT 100`)
	if err != nil {
		return []domain.SearchHistoryEntry{}
	}
	defer rows.Close()
	out := make([]domain.SearchHistoryEntry, 0)
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			continue
		}
		var h domain.SearchHistoryEntry
		if err := json.Unmarshal([]byte(payload), &h); err == nil {
			out = append(out, h)
		}
	}
	return out
}

func (s *Store) ClearHistory() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`DELETE FROM history`)
	return err
}

// Sync & Health metadata.
func (s *Store) SaveSyncMeta(res domain.SyncResult) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := json.Marshal(&res)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT OR REPLACE INTO sync_meta(provider_id, payload) VALUES (?, ?)`, res.ProviderID, string(raw))
	return err
}

func (s *Store) GetSyncMeta(providerID string) (*domain.SyncResult, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, false
	}
	var payload string
	if err := s.db.QueryRow(`SELECT payload FROM sync_meta WHERE provider_id = ?`, providerID).Scan(&payload); err != nil {
		return nil, false
	}
	var m domain.SyncResult
	if err := json.Unmarshal([]byte(payload), &m); err != nil {
		return nil, false
	}
	return &m, true
}

func (s *Store) SaveHealthMeta(providerID string, status domain.HealthStatus) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := json.Marshal(&status)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT OR REPLACE INTO health_meta(provider_id, payload) VALUES (?, ?)`, providerID, string(raw))
	return err
}

func (s *Store) GetHealthMeta(providerID string) (*domain.HealthStatus, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, false
	}
	var payload string
	if err := s.db.QueryRow(`SELECT payload FROM health_meta WHERE provider_id = ?`, providerID).Scan(&payload); err != nil {
		return nil, false
	}
	var m domain.HealthStatus
	if err := json.Unmarshal([]byte(payload), &m); err != nil {
		return nil, false
	}
	return &m, true
}
