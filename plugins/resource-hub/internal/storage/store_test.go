package storage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
)

func TestSQLiteOpenAndLosslessLegacyJSONMigration(t *testing.T) {
	stateDir := t.TempDir()
	dbDir := filepath.Join(stateDir, "db")
	if err := os.MkdirAll(dbDir, 0o750); err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	legacy := legacyDBState{
		SchemaVersion: 2,
		Settings: domain.AppSettings{
			PreferFormat:         "txt",
			DefaultExportUTF8:    true,
			KeepOriginal:         true,
			MaxConcurrentGlobal:  3,
			MaxConcurrentPerHost: 1,
			MaxStorageBytes:      1024 * 1024 * 512,
			MinFreeDiskBytes:     50 * 1024 * 1024,
			DefaultTimeoutSec:    10,
		},
		Tasks: map[string]*domain.DownloadTask{
			"dl-legacy-1": {
				ID:             "dl-legacy-1",
				Version:        4,
				IdempotencyKey: "idem-legacy-1",
				ResourceID:     "daizhige::医家/黄帝内经.txt",
				SourceID:       "daizhige",
				ExternalID:     "医家/黄帝内经.txt",
				FormatID:       "txt",
				Title:          "黄帝内经",
				State:          domain.StatePaused,
				BytesDownloaded: 128,
				TotalBytes:     512,
				ETag:           `"etag-v1"`,
				CreatedAt:      now,
				UpdatedAt:      now,
			},
		},
		Files: map[string]*domain.StoredFile{
			"file-legacy-1": {
				ID:           "file-legacy-1",
				TaskID:       "dl-legacy-1",
				ResourceID:   "daizhige::医家/黄帝内经.txt",
				SourceID:     "daizhige",
				Title:        "黄帝内经",
				Kind:         "export",
				Filename:     "黄帝内经.utf8.txt",
				RelativePath: "exports/黄帝内经.utf8.txt",
				MIME:         "text/plain; charset=utf-8",
				Encoding:     "utf-8",
				Size:         256,
				SHA256:       "abcdef123456",
				CreatedAt:    now,
			},
		},
		Favorites: map[string]*domain.FavoriteItem{
			"fav-legacy-1": {
				ID:         "fav-legacy-1",
				ResourceID: "chinese-poetry::tang-1",
				SourceID:   "chinese-poetry",
				Title:      "静夜思",
				Type:       "poetry",
				CreatedAt:  now,
			},
		},
		History: []domain.SearchHistoryEntry{
			{ID: "hist-legacy-1", Keyword: "黄帝内经", Type: "ancient-book", CreatedAt: now},
		},
		SyncMeta: map[string]*domain.SyncResult{
			"daizhige": {ProviderID: "daizhige", TreeSHA: "sha-old", ItemCount: 42, SyncedAt: now},
		},
		HealthMeta: map[string]*domain.HealthStatus{
			"daizhige": {Healthy: true, Status: "ok", Message: "ready", CheckedAt: now},
		},
		UpdatedAt: now,
	}

	raw, err := json.MarshalIndent(legacy, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(dbDir, "state.json")
	if err := os.WriteFile(legacyPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := Open(stateDir)
	if err != nil {
		t.Fatalf("Open with legacy JSON failed: %v", err)
	}
	defer store.Close()

	if store.StorageBackend() != "sqlite" {
		t.Fatalf("expected sqlite backend, got %s", store.StorageBackend())
	}
	if store.SchemaVersion() != LatestSchemaVersion {
		t.Fatalf("expected schema version %d, got %d", LatestSchemaVersion, store.SchemaVersion())
	}
	// Original state.json should be backed up, not lost.
	if _, err := os.Stat(legacyPath + ".migrated.bak"); err != nil {
		t.Fatalf("expected backup state.json.migrated.bak: %v", err)
	}
	if _, err := os.Stat(store.DBPath()); err != nil {
		t.Fatalf("expected sqlite db file: %v", err)
	}

	// Verify lossless migration of all entities.
	gotSettings := store.GetSettings()
	if gotSettings.MaxConcurrentGlobal != 3 || gotSettings.MaxConcurrentPerHost != 1 {
		t.Fatalf("settings not migrated losslessly: %+v", gotSettings)
	}
	if gotSettings.RemoteExport.Enabled || gotSettings.Aria2.Enabled || gotSettings.Integrations.MCPEnabled || gotSettings.Integrations.ExternalWritesEnabled {
		t.Fatalf("P2/P3 external write switches must remain disabled by default: %+v", gotSettings)
	}

	gotTask, ok := store.GetTask("dl-legacy-1")
	if !ok || gotTask.State != domain.StatePaused || gotTask.Version != 4 || gotTask.ETag != `"etag-v1"` {
		t.Fatalf("task not migrated losslessly: ok=%v task=%+v", ok, gotTask)
	}
	gotFile, ok := store.GetFile("file-legacy-1")
	if !ok || gotFile.SHA256 != "abcdef123456" || gotFile.Size != 256 {
		t.Fatalf("file not migrated losslessly: ok=%v file=%+v", ok, gotFile)
	}
	if store.TotalStoredBytes() != 256 {
		t.Fatalf("expected total stored bytes 256, got %d", store.TotalStoredBytes())
	}
	if favs := store.ListFavorites(); len(favs) != 1 || favs[0].Title != "静夜思" {
		t.Fatalf("favorites not migrated: %+v", favs)
	}
	if hist := store.ListHistory(); len(hist) != 1 || hist[0].Keyword != "黄帝内经" {
		t.Fatalf("history not migrated: %+v", hist)
	}
	if sm, ok := store.GetSyncMeta("daizhige"); !ok || sm.TreeSHA != "sha-old" {
		t.Fatalf("syncMeta not migrated: ok=%v sm=%+v", ok, sm)
	}
	if hm, ok := store.GetHealthMeta("daizhige"); !ok || !hm.Healthy {
		t.Fatalf("healthMeta not migrated: ok=%v hm=%+v", ok, hm)
	}

	// Verify optimistic version rejection on SQLite.
	if _, err := store.UpdateTaskVersioned("dl-legacy-1", 3, func(t *domain.DownloadTask) error {
		t.State = domain.StateQueued
		return nil
	}); err == nil {
		t.Fatalf("expected stale version rejection")
	}

	// Verify reopening SQLite preserves data cleanly.
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store2, err := Open(stateDir)
	if err != nil {
		t.Fatalf("reopen sqlite failed: %v", err)
	}
	defer store2.Close()
	if _, ok := store2.GetFile("file-legacy-1"); !ok {
		t.Fatalf("expected persisted file after sqlite reopen")
	}
}
