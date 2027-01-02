package storage

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
)

const LatestSchemaVersion = 6

// MigrationRecord records an applied schema migration.
type MigrationRecord struct {
	Version   int       `json:"version"`
	Name      string    `json:"name"`
	AppliedAt time.Time `json:"appliedAt"`
}

type sqlMigration struct {
	version int
	name    string
	up      func(tx *sql.Tx) error
}

var sqlMigrations = []sqlMigration{
	{
		version: 1,
		name:    "init_core_sqlite_tables",
		up: func(tx *sql.Tx) error {
			stmts := []string{
				`CREATE TABLE IF NOT EXISTS schema_migrations (
					version INTEGER PRIMARY KEY,
					name TEXT NOT NULL,
					applied_at TEXT NOT NULL
				);`,
				`CREATE TABLE IF NOT EXISTS kv_meta (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL
				);`,
				`CREATE TABLE IF NOT EXISTS settings (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					payload TEXT NOT NULL,
					updated_at TEXT NOT NULL
				);`,
				`CREATE TABLE IF NOT EXISTS tasks (
					id TEXT PRIMARY KEY,
					version INTEGER NOT NULL,
					idempotency_key TEXT NOT NULL DEFAULT '',
					source_id TEXT NOT NULL,
					state TEXT NOT NULL,
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					payload TEXT NOT NULL
				);`,
				`CREATE INDEX IF NOT EXISTS idx_tasks_state_created ON tasks(state, created_at);`,
				`CREATE INDEX IF NOT EXISTS idx_tasks_idempotency ON tasks(idempotency_key);`,
				`CREATE TABLE IF NOT EXISTS files (
					id TEXT PRIMARY KEY,
					task_id TEXT NOT NULL DEFAULT '',
					kind TEXT NOT NULL,
					sha256 TEXT NOT NULL DEFAULT '',
					size INTEGER NOT NULL DEFAULT 0,
					created_at TEXT NOT NULL,
					payload TEXT NOT NULL
				);`,
				`CREATE INDEX IF NOT EXISTS idx_files_sha256_kind ON files(sha256, kind);`,
				`CREATE INDEX IF NOT EXISTS idx_files_created ON files(created_at);`,
				`CREATE TABLE IF NOT EXISTS favorites (
					id TEXT PRIMARY KEY,
					resource_id TEXT NOT NULL,
					created_at TEXT NOT NULL,
					payload TEXT NOT NULL
				);`,
				`CREATE TABLE IF NOT EXISTS history (
					id TEXT PRIMARY KEY,
					created_at TEXT NOT NULL,
					payload TEXT NOT NULL
				);`,
				`CREATE INDEX IF NOT EXISTS idx_history_created ON history(created_at);`,
				`CREATE TABLE IF NOT EXISTS sync_meta (
					provider_id TEXT PRIMARY KEY,
					payload TEXT NOT NULL
				);`,
				`CREATE TABLE IF NOT EXISTS health_meta (
					provider_id TEXT PRIMARY KEY,
					payload TEXT NOT NULL
				);`,
			}
			for _, stmt := range stmts {
				if _, err := tx.Exec(stmt); err != nil {
					return err
				}
			}
			return nil
		},
	},
	{
		version: 2,
		name:    "ensure_defaults_and_limits",
		up: func(tx *sql.Tx) error {
			var existing string
			err := tx.QueryRow(`SELECT payload FROM settings WHERE id = 1`).Scan(&existing)
			cfg := domain.DefaultAppSettings()
			if err == nil && existing != "" {
				_ = json.Unmarshal([]byte(existing), &cfg)
			} else if err != nil && err != sql.ErrNoRows {
				return err
			}
			normalizeSettings(&cfg)
			raw, err := json.Marshal(cfg)
			if err != nil {
				return err
			}
			_, err = tx.Exec(`INSERT OR REPLACE INTO settings(id, payload, updated_at) VALUES (1, ?, ?)`,
				string(raw), time.Now().UTC().Format(time.RFC3339Nano))
			return err
		},
	},
	{
		version: 3,
		name:    "ensure_p2_p3_safe_defaults",
		up: func(tx *sql.Tx) error {
			var existing string
			err := tx.QueryRow(`SELECT payload FROM settings WHERE id = 1`).Scan(&existing)
			cfg := domain.DefaultAppSettings()
			if err == nil && existing != "" {
				_ = json.Unmarshal([]byte(existing), &cfg)
			} else if err != nil && err != sql.ErrNoRows {
				return err
			}
			normalizeSettings(&cfg)
			raw, err := json.Marshal(cfg)
			if err != nil {
				return err
			}
			_, err = tx.Exec(`INSERT OR REPLACE INTO settings(id, payload, updated_at) VALUES (1, ?, ?)`,
				string(raw), time.Now().UTC().Format(time.RFC3339Nano))
			return err
		},
	},
	{version: 4, name: "resource_type_definitions", up: func(tx *sql.Tx) error {
		_, err := tx.Exec("CREATE TABLE IF NOT EXISTS resource_types (id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
		return err
	}},
	{version: 5, name: "catalog_revisions", up: func(tx *sql.Tx) error {
		if _, err := tx.Exec("CREATE TABLE catalog_revisions (resource_id TEXT NOT NULL,digest TEXT NOT NULL, observed_at TEXT NOT NULL,payload TEXT NOT NULL)"); err != nil {
			return err
		}
		_, err := tx.Exec("CREATE INDEX catalog_revisions_resource ON catalog_revisions(resource_id)")
		return err
	}},
	{version: 6, name: "agent_records", up: func(tx *sql.Tx) error {
		_, err := tx.Exec("CREATE TABLE agent_records (kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(kind,id))")
		return err
	}},
}

func normalizeSettings(cfg *domain.AppSettings) {
	def := domain.DefaultAppSettings()
	if cfg.PreferFormat == "" {
		cfg.PreferFormat = def.PreferFormat
	}
	if cfg.MaxConcurrentGlobal <= 0 {
		cfg.MaxConcurrentGlobal = def.MaxConcurrentGlobal
	}
	if cfg.MaxConcurrentPerHost <= 0 {
		cfg.MaxConcurrentPerHost = def.MaxConcurrentPerHost
	}
	if cfg.MaxStorageBytes <= 0 {
		cfg.MaxStorageBytes = def.MaxStorageBytes
	}
	if cfg.MinFreeDiskBytes <= 0 {
		cfg.MinFreeDiskBytes = def.MinFreeDiskBytes
	}
	if cfg.DefaultTimeoutSec <= 0 {
		cfg.DefaultTimeoutSec = def.DefaultTimeoutSec
	}
}

func (s *Store) runMigrations() error {
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY,
		name TEXT NOT NULL,
		applied_at TEXT NOT NULL
	);`); err != nil {
		return fmt.Errorf("init schema_migrations: %w", err)
	}

	var currentVersion int
	if err := s.db.QueryRow(`SELECT COALESCE(MAX(version), 0) FROM schema_migrations`).Scan(&currentVersion); err != nil {
		return fmt.Errorf("query schema version: %w", err)
	}

	for _, m := range sqlMigrations {
		if currentVersion >= m.version {
			continue
		}
		tx, err := s.db.Begin()
		if err != nil {
			return fmt.Errorf("begin migration %d: %w", m.version, err)
		}
		if err := m.up(tx); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("apply migration %d (%s): %w", m.version, m.name, err)
		}
		if _, err := tx.Exec(`INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)`,
			m.version, m.name, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("record migration %d: %w", m.version, err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit migration %d: %w", m.version, err)
		}
		currentVersion = m.version
	}
	return nil
}

// legacyDBState mirrors the previous JSON state.json format for lossless migration.
type legacyDBState struct {
	SchemaVersion int                             `json:"schemaVersion"`
	Migrations    []MigrationRecord               `json:"migrations"`
	Settings      domain.AppSettings              `json:"settings"`
	Tasks         map[string]*domain.DownloadTask `json:"tasks"`
	Files         map[string]*domain.StoredFile   `json:"files"`
	Favorites     map[string]*domain.FavoriteItem `json:"favorites"`
	History       []domain.SearchHistoryEntry     `json:"history"`
	SyncMeta      map[string]*domain.SyncResult   `json:"syncMeta"`
	HealthMeta    map[string]*domain.HealthStatus `json:"healthMeta"`
	UpdatedAt     time.Time                       `json:"updatedAt"`
}

// migrateLegacyJSON losslessly imports an existing db/state.json into SQLite inside a single transaction
// and renames state.json to state.json.migrated.bak as a preserved backup.
func (s *Store) migrateLegacyJSON() error {
	legacyPath := filepath.Join(s.layout.DBDir, "state.json")
	raw, err := os.ReadFile(legacyPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read legacy state.json: %w", err)
	}
	if len(raw) == 0 {
		return nil
	}

	var marker string
	err = s.db.QueryRow(`SELECT value FROM kv_meta WHERE key = 'legacy_json_migrated'`).Scan(&marker)
	if err == nil && marker != "" {
		return nil
	}
	if err != nil && err != sql.ErrNoRows {
		return err
	}

	var st legacyDBState
	if err := json.Unmarshal(raw, &st); err != nil {
		return fmt.Errorf("decode legacy state.json: %w", err)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	cfg := st.Settings
	normalizeSettings(&cfg)
	// Ensure legacy migration never implicitly enables P2/P3 external writes.
	cfg.RemoteExport.Enabled = false
	cfg.Aria2.Enabled = false
	cfg.Integrations.MCPEnabled = false
	cfg.Integrations.MCPAllowWrite = false
	cfg.Integrations.ExternalWritesEnabled = false
	cfg.Integrations.SafeExportEnabled = true
	if cfgRaw, err := json.Marshal(cfg); err == nil {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO settings(id, payload, updated_at) VALUES (1, ?, ?)`,
			string(cfgRaw), time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			return err
		}
	}

	for id, t := range st.Tasks {
		if t == nil {
			continue
		}
		if t.ID == "" {
			t.ID = id
		}
		if t.Version <= 0 {
			t.Version = 1
		}
		b, err := json.Marshal(t)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO tasks(id, version, idempotency_key, source_id, state, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			t.ID, t.Version, t.IdempotencyKey, t.SourceID, string(t.State),
			t.CreatedAt.UTC().Format(time.RFC3339Nano), t.UpdatedAt.UTC().Format(time.RFC3339Nano), string(b)); err != nil {
			return err
		}
	}

	for id, f := range st.Files {
		if f == nil {
			continue
		}
		if f.ID == "" {
			f.ID = id
		}
		b, err := json.Marshal(f)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO files(id, task_id, kind, sha256, size, created_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			f.ID, f.TaskID, f.Kind, f.SHA256, f.Size, f.CreatedAt.UTC().Format(time.RFC3339Nano), string(b)); err != nil {
			return err
		}
	}

	for id, fav := range st.Favorites {
		if fav == nil {
			continue
		}
		if fav.ID == "" {
			fav.ID = id
		}
		b, err := json.Marshal(fav)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO favorites(id, resource_id, created_at, payload) VALUES (?, ?, ?, ?)`,
			fav.ID, fav.ResourceID, fav.CreatedAt.UTC().Format(time.RFC3339Nano), string(b)); err != nil {
			return err
		}
	}

	for _, h := range st.History {
		if h.ID == "" {
			continue
		}
		b, err := json.Marshal(h)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO history(id, created_at, payload) VALUES (?, ?, ?)`,
			h.ID, h.CreatedAt.UTC().Format(time.RFC3339Nano), string(b)); err != nil {
			return err
		}
	}

	for pid, sm := range st.SyncMeta {
		if sm == nil {
			continue
		}
		if sm.ProviderID == "" {
			sm.ProviderID = pid
		}
		b, err := json.Marshal(sm)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO sync_meta(provider_id, payload) VALUES (?, ?)`, sm.ProviderID, string(b)); err != nil {
			return err
		}
	}

	for pid, hm := range st.HealthMeta {
		if hm == nil {
			continue
		}
		b, err := json.Marshal(hm)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO health_meta(provider_id, payload) VALUES (?, ?)`, pid, string(b)); err != nil {
			return err
		}
	}

	if _, err := tx.Exec(`INSERT OR REPLACE INTO kv_meta(key, value) VALUES ('legacy_json_migrated', ?)`,
		time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		return err
	}

	if err := tx.Commit(); err != nil {
		return err
	}
	tx = nil

	// Preserve original JSON as backup rather than deleting it.
	backupPath := legacyPath + ".migrated.bak"
	_ = os.Rename(legacyPath, backupPath)
	return nil
}
