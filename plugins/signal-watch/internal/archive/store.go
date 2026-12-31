package archive

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"lwt/plugins/signal-watch/internal/dedup"
	"lwt/plugins/signal-watch/internal/model"
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS items_index (
	item_id TEXT PRIMARY KEY,
	source_id TEXT NOT NULL,
	source_family TEXT NOT NULL,
	category TEXT NOT NULL,
	kind TEXT NOT NULL,
	canonical_url TEXT NOT NULL,
	external_uid TEXT NOT NULL,
	canonical_key TEXT NOT NULL,
	content_sha256 TEXT NOT NULL,
	simhash64 INTEGER NOT NULL,
	cluster_id TEXT NOT NULL,
	duplicate_of TEXT NOT NULL DEFAULT '',
	revision INTEGER NOT NULL DEFAULT 1,
	title TEXT NOT NULL,
	summary TEXT NOT NULL,
	body_ref TEXT NOT NULL DEFAULT '',
	body_truncated INTEGER NOT NULL DEFAULT 0,
	content_degraded INTEGER NOT NULL DEFAULT 0,
	degrade_reason TEXT NOT NULL DEFAULT '',
	authors_json TEXT NOT NULL DEFAULT '[]',
	domain TEXT NOT NULL DEFAULT '',
	lang TEXT NOT NULL DEFAULT 'other',
	published_at TEXT NOT NULL,
	published_unix INTEGER NOT NULL,
	published_estimated INTEGER NOT NULL DEFAULT 0,
	fetched_at TEXT NOT NULL,
	metrics_json TEXT NOT NULL DEFAULT '{}',
	metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_items_canonical_key ON items_index(canonical_key);
CREATE INDEX IF NOT EXISTS idx_items_content_sha256 ON items_index(content_sha256);
CREATE INDEX IF NOT EXISTS idx_items_cluster_id ON items_index(cluster_id);
CREATE INDEX IF NOT EXISTS idx_items_cat_pub ON items_index(category, published_unix DESC);
CREATE INDEX IF NOT EXISTS idx_items_pub ON items_index(published_unix DESC);

CREATE TABLE IF NOT EXISTS dedup_simhash (
	item_id TEXT PRIMARY KEY,
	cluster_id TEXT NOT NULL,
	simhash64 INTEGER NOT NULL,
	band0 INTEGER NOT NULL,
	band1 INTEGER NOT NULL,
	band2 INTEGER NOT NULL,
	band3 INTEGER NOT NULL,
	published_unix INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_simhash_b0 ON dedup_simhash(band0, published_unix);
CREATE INDEX IF NOT EXISTS idx_simhash_b1 ON dedup_simhash(band1, published_unix);
CREATE INDEX IF NOT EXISTS idx_simhash_b2 ON dedup_simhash(band2, published_unix);
CREATE INDEX IF NOT EXISTS idx_simhash_b3 ON dedup_simhash(band3, published_unix);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_items USING fts5(
	item_id UNINDEXED,
	title,
	summary,
	authors,
	category UNINDEXED
);

CREATE TABLE IF NOT EXISTS source_checkpoints (
	source_id TEXT PRIMARY KEY,
	cursor TEXT NOT NULL DEFAULT '',
	etag TEXT NOT NULL DEFAULT '',
	last_modified TEXT NOT NULL DEFAULT '',
	watermark_unix INTEGER NOT NULL DEFAULT 0,
	last_run_id TEXT NOT NULL DEFAULT '',
	extra_json TEXT NOT NULL DEFAULT '{}',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trend_snapshots (
	topic_id TEXT NOT NULL,
	bucket_date TEXT NOT NULL,
	effective_volume REAL NOT NULL,
	raw_count INTEGER NOT NULL,
	cluster_count INTEGER NOT NULL,
	resonance REAL NOT NULL,
	sentiment_shrunk REAL NOT NULL,
	momentum REAL NOT NULL,
	computed_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, bucket_date)
);
`

// Store manages the SQLite WAL + FTS5 index with split single-writer and read-only pools.
type Store struct {
	mu      sync.RWMutex
	writeMu sync.Mutex
	dbPath  string
	writeDB *sql.DB
	readDB  *sql.DB
}

func OpenStore(stateDir string) (*Store, error) {
	indexDir := filepath.Join(stateDir, "index")
	if err := os.MkdirAll(indexDir, 0o755); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(indexDir, "signal.db")
	wdb, rdb, err := openPoolPair(dbPath)
	if err != nil {
		return nil, err
	}
	return &Store{
		dbPath:  dbPath,
		writeDB: wdb,
		readDB:  rdb,
	}, nil
}

func openPoolPair(dbPath string) (*sql.DB, *sql.DB, error) {
	wdsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=busy_timeout(5000)&_pragma=mmap_size(33554432)", url.PathEscape(dbPath))
	// Use plain path with query params for modernc.org/sqlite compatibility.
	wdsn = fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=busy_timeout(5000)&_pragma=mmap_size(33554432)", filepath.ToSlash(dbPath))
	wdb, err := sql.Open("sqlite", wdsn)
	if err != nil {
		return nil, nil, err
	}
	wdb.SetMaxOpenConns(1)
	wdb.SetMaxIdleConns(1)
	if _, err := wdb.Exec(schemaSQL); err != nil {
		_ = wdb.Close()
		return nil, nil, fmt.Errorf("init sqlite schema: %w", err)
	}

	rdsn := fmt.Sprintf("file:%s?mode=ro&_pragma=busy_timeout(5000)&_pragma=mmap_size(33554432)", filepath.ToSlash(dbPath))
	rdb, err := sql.Open("sqlite", rdsn)
	if err != nil {
		_ = wdb.Close()
		return nil, nil, err
	}
	rdb.SetMaxOpenConns(4)
	rdb.SetMaxIdleConns(4)
	return wdb, rdb, nil
}

func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var firstErr error
	if s.readDB != nil {
		if err := s.readDB.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		s.readDB = nil
	}
	if s.writeDB != nil {
		if err := s.writeDB.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		s.writeDB = nil
	}
	return firstErr
}

func (s *Store) CheckpointWAL() error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.mu.RLock()
	wdb := s.writeDB
	s.mu.RUnlock()
	if wdb == nil {
		return nil
	}
	_, err := wdb.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	return err
}

// DedupDecision describes the outcome of L1/L2/L3 checking before archiving.
type DedupDecision struct {
	Level       string // "none" | "L1" | "L2_exact" | "L2_revision" | "L3_near"
	SkipArchive bool
	ClusterID   string
	DuplicateOf string
	Revision    int
}

// ClassifyDedup evaluates L1 (canonical_key), L2 (content_sha256), and L3 (SimHash 4x16-bit bands, Hamming <= 3 within 7d).
func (s *Store) ClassifyDedup(ctx context.Context, it *model.SignalItem) (DedupDecision, error) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()

	// L1: exact (source_id, canonical_uid) match
	var existingID, existingSHA, existingCluster string
	var existingRev int
	err := rdb.QueryRowContext(ctx,
		`SELECT item_id, content_sha256, cluster_id, revision FROM items_index WHERE canonical_key = ? ORDER BY revision DESC LIMIT 1`,
		it.Dedup.CanonicalKey,
	).Scan(&existingID, &existingSHA, &existingCluster, &existingRev)
	if err == nil {
		if existingSHA == it.Dedup.ContentSHA256 {
			return DedupDecision{
				Level:       "L1",
				SkipArchive: true,
				ClusterID:   existingCluster,
				DuplicateOf: existingID,
				Revision:    existingRev,
			}, nil
		}
		// Same canonical key, content changed -> L2 revision+1
		return DedupDecision{
			Level:       "L2_revision",
			SkipArchive: false,
			ClusterID:   existingCluster,
			DuplicateOf: "",
			Revision:    existingRev + 1,
		}, nil
	}

	// L2: different source/key, identical content_sha256
	err = rdb.QueryRowContext(ctx,
		`SELECT item_id, cluster_id FROM items_index WHERE content_sha256 = ? ORDER BY published_unix ASC LIMIT 1`,
		it.Dedup.ContentSHA256,
	).Scan(&existingID, &existingCluster)
	if err == nil {
		return DedupDecision{
			Level:       "L2_exact",
			SkipArchive: false,
			ClusterID:   existingCluster,
			DuplicateOf: existingID,
			Revision:    1,
		}, nil
	}

	// L3: SimHash 4x16-bit band inverted index within 7-day sliding window, Hamming <= 3
	if it.Dedup.SimHash64 != 0 {
		bands := dedup.SimHashBands(it.Dedup.SimHash64)
		windowStart := it.BucketTime().AddDate(0, 0, -7).Unix()
		rows, qerr := rdb.QueryContext(ctx, `
			SELECT item_id, cluster_id, simhash64 FROM dedup_simhash
			WHERE published_unix >= ? AND (band0 = ? OR band1 = ? OR band2 = ? OR band3 = ?)
			LIMIT 200`,
			windowStart, int64(bands[0]), int64(bands[1]), int64(bands[2]), int64(bands[3]),
		)
		if qerr == nil {
			defer rows.Close()
			for rows.Next() {
				var candID, candCluster string
				var candHash int64
				if serr := rows.Scan(&candID, &candCluster, &candHash); serr == nil {
					if dedup.HammingDistance(it.Dedup.SimHash64, uint64(candHash)) <= 3 {
						return DedupDecision{
							Level:       "L3_near",
							SkipArchive: false,
							ClusterID:   candCluster,
							DuplicateOf: candID,
							Revision:    1,
						}, nil
					}
				}
			}
		}
	}

	return DedupDecision{
		Level:       "none",
		SkipArchive: false,
		ClusterID:   it.ItemID,
		Revision:    1,
	}, nil
}

// UpsertItemsAndCheckpoint writes items to items_index, fts_items, dedup_simhash, and advances checkpoint in a single SQLite transaction.
func (s *Store) UpsertItemsAndCheckpoint(ctx context.Context, items []*model.SignalItem, cp *model.Checkpoint) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.mu.RLock()
	wdb := s.writeDB
	s.mu.RUnlock()
	return upsertBatchTx(ctx, wdb, items, cp)
}

func upsertBatchTx(ctx context.Context, db *sql.DB, items []*model.SignalItem, cp *model.Checkpoint) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := insertItemsIntoTx(ctx, tx, items); err != nil {
		return err
	}
	if cp != nil && cp.SourceID != "" {
		extraJSON, _ := json.Marshal(cp.Extra)
		if len(extraJSON) == 0 || string(extraJSON) == "null" {
			extraJSON = []byte("{}")
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO source_checkpoints (source_id, cursor, etag, last_modified, watermark_unix, last_run_id, extra_json, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(source_id) DO UPDATE SET
				cursor=excluded.cursor,
				etag=excluded.etag,
				last_modified=excluded.last_modified,
				watermark_unix=excluded.watermark_unix,
				last_run_id=excluded.last_run_id,
				extra_json=excluded.extra_json,
				updated_at=excluded.updated_at`,
			cp.SourceID, cp.Cursor, cp.ETag, cp.LastModified, cp.WatermarkUnix, cp.LastRunID, string(extraJSON), time.Now().UTC().Format(time.RFC3339),
		)
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

func insertItemsIntoTx(ctx context.Context, tx *sql.Tx, items []*model.SignalItem) error {
	if len(items) == 0 {
		return nil
	}
	stmtItem, err := tx.PrepareContext(ctx, `
		INSERT OR REPLACE INTO items_index (
			item_id, source_id, source_family, category, kind, canonical_url, external_uid,
			canonical_key, content_sha256, simhash64, cluster_id, duplicate_of, revision,
			title, summary, body_ref, body_truncated, content_degraded, degrade_reason,
			authors_json, domain, lang, published_at, published_unix, published_estimated,
			fetched_at, metrics_json, metadata_json
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer stmtItem.Close()

	stmtSim, err := tx.PrepareContext(ctx, `
		INSERT OR REPLACE INTO dedup_simhash (item_id, cluster_id, simhash64, band0, band1, band2, band3, published_unix)
		VALUES (?,?,?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer stmtSim.Close()

	stmtDelFTS, err := tx.PrepareContext(ctx, `DELETE FROM fts_items WHERE item_id = ?`)
	if err != nil {
		return err
	}
	defer stmtDelFTS.Close()

	stmtInsFTS, err := tx.PrepareContext(ctx, `INSERT INTO fts_items (item_id, title, summary, authors, category) VALUES (?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer stmtInsFTS.Close()

	for _, it := range items {
		authorsJSON, _ := json.Marshal(it.Authors)
		if len(authorsJSON) == 0 || string(authorsJSON) == "null" {
			authorsJSON = []byte("[]")
		}
		metricsJSON, _ := json.Marshal(it.Metrics)
		metaJSON, _ := json.Marshal(it.Metadata)
		if len(metaJSON) == 0 || string(metaJSON) == "null" {
			metaJSON = []byte("{}")
		}
		pubTime := it.BucketTime()
		cid := it.Dedup.ClusterID
		if cid == "" {
			cid = it.ItemID
		}
		rev := it.Dedup.Revision
		if rev <= 0 {
			rev = 1
		}
		if _, err := stmtItem.ExecContext(ctx,
			it.ItemID, it.SourceID, it.SourceFamily, it.Category, it.Kind, it.CanonicalURL, it.ExternalUID,
			it.Dedup.CanonicalKey, it.Dedup.ContentSHA256, int64(it.Dedup.SimHash64), cid, it.Dedup.DuplicateOf, rev,
			it.Title, it.Summary, it.BodyRef, boolToInt(it.BodyTruncated), boolToInt(it.ContentDegraded), it.DegradeReason,
			string(authorsJSON), it.Domain, it.Lang, pubTime.Format(time.RFC3339), pubTime.Unix(), boolToInt(it.PublishedEstimated),
			it.FetchedAt.UTC().Format(time.RFC3339), string(metricsJSON), string(metaJSON),
		); err != nil {
			return err
		}

		bands := dedup.SimHashBands(it.Dedup.SimHash64)
		if _, err := stmtSim.ExecContext(ctx,
			it.ItemID, cid, int64(it.Dedup.SimHash64),
			int64(bands[0]), int64(bands[1]), int64(bands[2]), int64(bands[3]), pubTime.Unix(),
		); err != nil {
			return err
		}

		_, _ = stmtDelFTS.ExecContext(ctx, it.ItemID)
		if _, err := stmtInsFTS.ExecContext(ctx, it.ItemID, it.Title, it.Summary, strings.Join(it.Authors, " "), it.Category); err != nil {
			return err
		}
	}
	return nil
}

// UpdateItemMetrics refreshes metrics_json on L1 hits without duplicating archive rows.
func (s *Store) UpdateItemMetrics(ctx context.Context, itemID string, metrics model.ItemMetrics) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.mu.RLock()
	wdb := s.writeDB
	s.mu.RUnlock()
	data, _ := json.Marshal(metrics)
	_, err := wdb.ExecContext(ctx, `UPDATE items_index SET metrics_json = ? WHERE item_id = ?`, string(data), itemID)
	return err
}

func (s *Store) GetCheckpoint(ctx context.Context, sourceID string) (*model.Checkpoint, error) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()
	var cp model.Checkpoint
	var extraStr, updStr string
	err := rdb.QueryRowContext(ctx, `
		SELECT source_id, cursor, etag, last_modified, watermark_unix, last_run_id, extra_json, updated_at
		FROM source_checkpoints WHERE source_id = ?`, sourceID,
	).Scan(&cp.SourceID, &cp.Cursor, &cp.ETag, &cp.LastModified, &cp.WatermarkUnix, &cp.LastRunID, &extraStr, &updStr)
	if err != nil {
		if err == sql.ErrNoRows {
			return &model.Checkpoint{SourceID: sourceID, Extra: map[string]any{}}, nil
		}
		return nil, err
	}
	_ = json.Unmarshal([]byte(extraStr), &cp.Extra)
	if cp.Extra == nil {
		cp.Extra = map[string]any{}
	}
	cp.UpdatedAt, _ = time.Parse(time.RFC3339, updStr)
	return &cp, nil
}

type SearchFilter struct {
	Category  string
	FromUnix  int64
	ToUnix    int64
	Query     string
	DedupMode string // "cluster" (default) | "raw"
	Limit     int
	Offset    int
}

type SearchResultItem struct {
	model.SignalItem
	ClusterMembers int `json:"cluster_members"`
}

func (s *Store) SearchItems(ctx context.Context, f SearchFilter) ([]SearchResultItem, error) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()

	if f.Limit <= 0 {
		f.Limit = 20
	}
	if f.Limit > 200 {
		f.Limit = 200
	}
	if f.DedupMode == "" {
		f.DedupMode = "cluster"
	}

	var args []any
	var where []string

	joinClause := ""
	if strings.TrimSpace(f.Query) != "" {
		q := sanitizeFTSQuery(f.Query)
		if q != "" {
			joinClause = " JOIN fts_items ON fts_items.item_id = i.item_id "
			where = append(where, "fts_items MATCH ?")
			args = append(args, q)
		}
	}
	if f.Category != "" {
		where = append(where, "i.category = ?")
		args = append(args, f.Category)
	}
	if f.FromUnix > 0 {
		where = append(where, "i.published_unix >= ?")
		args = append(args, f.FromUnix)
	}
	if f.ToUnix > 0 {
		where = append(where, "i.published_unix <= ?")
		args = append(args, f.ToUnix)
	}
	if f.DedupMode == "cluster" {
		where = append(where, "i.duplicate_of = ''")
	}

	sqlQuery := `SELECT i.item_id, i.source_id, i.source_family, i.category, i.kind, i.canonical_url, i.external_uid,
		i.canonical_key, i.content_sha256, i.simhash64, i.cluster_id, i.duplicate_of, i.revision,
		i.title, i.summary, i.body_ref, i.body_truncated, i.content_degraded, i.degrade_reason,
		i.authors_json, i.domain, i.lang, i.published_at, i.published_estimated, i.fetched_at,
		i.metrics_json, i.metadata_json,
		(SELECT COUNT(*) FROM items_index c WHERE c.cluster_id = i.cluster_id) AS cluster_members
		FROM items_index i ` + joinClause
	if len(where) > 0 {
		sqlQuery += " WHERE " + strings.Join(where, " AND ")
	}
	sqlQuery += " ORDER BY i.published_unix DESC LIMIT ? OFFSET ?"
	args = append(args, f.Limit, f.Offset)

	rows, err := rdb.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		// Fallback to LIKE if FTS5 query syntax fails on unusual punctuation
		if strings.TrimSpace(f.Query) != "" {
			return s.searchItemsLikeFallback(ctx, f)
		}
		return nil, err
	}
	defer rows.Close()
	return scanSearchRows(rows)
}

func (s *Store) searchItemsLikeFallback(ctx context.Context, f SearchFilter) ([]SearchResultItem, error) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()

	var args []any
	var where []string
	like := "%" + strings.TrimSpace(f.Query) + "%"
	where = append(where, "(i.title LIKE ? OR i.summary LIKE ?)")
	args = append(args, like, like)
	if f.Category != "" {
		where = append(where, "i.category = ?")
		args = append(args, f.Category)
	}
	if f.FromUnix > 0 {
		where = append(where, "i.published_unix >= ?")
		args = append(args, f.FromUnix)
	}
	if f.ToUnix > 0 {
		where = append(where, "i.published_unix <= ?")
		args = append(args, f.ToUnix)
	}
	if f.DedupMode == "cluster" {
		where = append(where, "i.duplicate_of = ''")
	}
	sqlQuery := `SELECT i.item_id, i.source_id, i.source_family, i.category, i.kind, i.canonical_url, i.external_uid,
		i.canonical_key, i.content_sha256, i.simhash64, i.cluster_id, i.duplicate_of, i.revision,
		i.title, i.summary, i.body_ref, i.body_truncated, i.content_degraded, i.degrade_reason,
		i.authors_json, i.domain, i.lang, i.published_at, i.published_estimated, i.fetched_at,
		i.metrics_json, i.metadata_json,
		(SELECT COUNT(*) FROM items_index c WHERE c.cluster_id = i.cluster_id) AS cluster_members
		FROM items_index i WHERE ` + strings.Join(where, " AND ") + ` ORDER BY i.published_unix DESC LIMIT ? OFFSET ?`
	args = append(args, f.Limit, f.Offset)
	rows, err := rdb.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanSearchRows(rows)
}

func sanitizeFTSQuery(raw string) string {
	tokens := strings.Fields(raw)
	if len(tokens) == 0 {
		return ""
	}
	var quoted []string
	for _, t := range tokens {
		clean := strings.ReplaceAll(t, `"`, "")
		if clean != "" {
			quoted = append(quoted, `"`+clean+`"`)
		}
	}
	return strings.Join(quoted, " ")
}

func scanSearchRows(rows *sql.Rows) ([]SearchResultItem, error) {
	var out []SearchResultItem
	for rows.Next() {
		var r SearchResultItem
		var simHash int64
		var bodyTrunc, degraded, pubEst int
		var authorsStr, pubStr, fetchStr, metricsStr, metaStr string
		if err := rows.Scan(
			&r.ItemID, &r.SourceID, &r.SourceFamily, &r.Category, &r.Kind, &r.CanonicalURL, &r.ExternalUID,
			&r.Dedup.CanonicalKey, &r.Dedup.ContentSHA256, &simHash, &r.Dedup.ClusterID, &r.Dedup.DuplicateOf, &r.Dedup.Revision,
			&r.Title, &r.Summary, &r.BodyRef, &bodyTrunc, &degraded, &r.DegradeReason,
			&authorsStr, &r.Domain, &r.Lang, &pubStr, &pubEst, &fetchStr,
			&metricsStr, &metaStr, &r.ClusterMembers,
		); err != nil {
			return nil, err
		}
		r.Dedup.SimHash64 = uint64(simHash)
		r.BodyTruncated = bodyTrunc != 0
		r.ContentDegraded = degraded != 0
		r.PublishedEstimated = pubEst != 0
		_ = json.Unmarshal([]byte(authorsStr), &r.Authors)
		_ = json.Unmarshal([]byte(metricsStr), &r.Metrics)
		_ = json.Unmarshal([]byte(metaStr), &r.Metadata)
		r.PublishedAt, _ = time.Parse(time.RFC3339, pubStr)
		r.FetchedAt, _ = time.Parse(time.RFC3339, fetchStr)
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) GetItemWithCluster(ctx context.Context, itemID string) (*model.SignalItem, []model.SignalItem, error) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()

	rows, err := rdb.QueryContext(ctx, `SELECT i.item_id, i.source_id, i.source_family, i.category, i.kind, i.canonical_url, i.external_uid,
		i.canonical_key, i.content_sha256, i.simhash64, i.cluster_id, i.duplicate_of, i.revision,
		i.title, i.summary, i.body_ref, i.body_truncated, i.content_degraded, i.degrade_reason,
		i.authors_json, i.domain, i.lang, i.published_at, i.published_estimated, i.fetched_at,
		i.metrics_json, i.metadata_json, 1
		FROM items_index i WHERE i.item_id = ?`, itemID)
	if err != nil {
		return nil, nil, err
	}
	items, err := scanSearchRows(rows)
	_ = rows.Close()
	if err != nil || len(items) == 0 {
		return nil, nil, sql.ErrNoRows
	}
	mainItem := items[0].SignalItem

	cRows, err := rdb.QueryContext(ctx, `SELECT i.item_id, i.source_id, i.source_family, i.category, i.kind, i.canonical_url, i.external_uid,
		i.canonical_key, i.content_sha256, i.simhash64, i.cluster_id, i.duplicate_of, i.revision,
		i.title, i.summary, i.body_ref, i.body_truncated, i.content_degraded, i.degrade_reason,
		i.authors_json, i.domain, i.lang, i.published_at, i.published_estimated, i.fetched_at,
		i.metrics_json, i.metadata_json, 1
		FROM items_index i WHERE i.cluster_id = ? ORDER BY i.published_unix ASC LIMIT 50`, mainItem.Dedup.ClusterID)
	if err != nil {
		return &mainItem, nil, nil
	}
	defer cRows.Close()
	clusterRes, _ := scanSearchRows(cRows)
	members := make([]model.SignalItem, 0, len(clusterRes))
	for _, cr := range clusterRes {
		members = append(members, cr.SignalItem)
	}
	return &mainItem, members, nil
}

func (s *Store) Counts(ctx context.Context) (totalItems int64, totalClusters int64) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()
	_ = rdb.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT cluster_id) FROM items_index`).Scan(&totalItems, &totalClusters)
	return
}

func (s *Store) ListItemsInWindow(ctx context.Context, categories []string, fromUnix, toUnix int64) ([]model.SignalItem, error) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()
	var args []any
	where := []string{"i.published_unix >= ? AND i.published_unix <= ?"}
	args = append(args, fromUnix, toUnix)
	if len(categories) > 0 {
		placeholders := make([]string, len(categories))
		for i, c := range categories {
			placeholders[i] = "?"
			args = append(args, c)
		}
		where = append(where, "i.category IN ("+strings.Join(placeholders, ",")+")")
	}
	q := `SELECT i.item_id, i.source_id, i.source_family, i.category, i.kind, i.canonical_url, i.external_uid,
		i.canonical_key, i.content_sha256, i.simhash64, i.cluster_id, i.duplicate_of, i.revision,
		i.title, i.summary, i.body_ref, i.body_truncated, i.content_degraded, i.degrade_reason,
		i.authors_json, i.domain, i.lang, i.published_at, i.published_estimated, i.fetched_at,
		i.metrics_json, i.metadata_json, 1
		FROM items_index i WHERE ` + strings.Join(where, " AND ") + ` ORDER BY i.published_unix ASC LIMIT 10000`
	rows, err := rdb.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	res, err := scanSearchRows(rows)
	if err != nil {
		return nil, err
	}
	out := make([]model.SignalItem, 0, len(res))
	for _, r := range res {
		out = append(out, r.SignalItem)
	}
	return out, nil
}

func (s *Store) SaveTrendSnapshot(ctx context.Context, topicID, bucketDate string, tm model.TrendMetrics) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.mu.RLock()
	wdb := s.writeDB
	s.mu.RUnlock()
	_, err := wdb.ExecContext(ctx, `
		INSERT OR REPLACE INTO trend_snapshots (topic_id, bucket_date, effective_volume, raw_count, cluster_count, resonance, sentiment_shrunk, momentum, computed_at)
		VALUES (?,?,?,?,?,?,?,?,?)`,
		topicID, bucketDate, tm.EffectiveVolume, tm.RawCount, tm.ClusterCount, tm.Resonance, tm.SentimentShrunk, tm.Momentum, tm.ComputedAt.UTC().Format(time.RFC3339),
	)
	return err
}

func (s *Store) GetHistoricalEffectiveVolumes(ctx context.Context, topicID string, beforeDate string, days int) ([]float64, error) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()
	if days <= 0 {
		days = 14
	}
	rows, err := rdb.QueryContext(ctx, `
		SELECT effective_volume FROM trend_snapshots
		WHERE topic_id = ? AND bucket_date < ?
		ORDER BY bucket_date DESC LIMIT ?`, topicID, beforeDate, days)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var vols []float64
	for rows.Next() {
		var v float64
		if err := rows.Scan(&v); err == nil {
			vols = append(vols, v)
		}
	}
	return vols, nil
}

// RebuildShadow performs an offline Shadow DB rebuild from Archive-as-Source-of-Truth,
// verifies SQLite + FTS5 integrity, catches up tail items under brief write lock, and atomically swaps signal.db.
func (s *Store) RebuildShadow(ctx context.Context, arch *Manager) (int64, error) {
	rebuildPath := s.dbPath + ".rebuild"
	_ = os.Remove(rebuildPath)
	_ = os.Remove(rebuildPath + "-wal")
	_ = os.Remove(rebuildPath + "-shm")

	shadowDB, err := sql.Open("sqlite", fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=busy_timeout(5000)", filepath.ToSlash(rebuildPath)))
	if err != nil {
		return 0, err
	}
	shadowDB.SetMaxOpenConns(1)
	cleanupShadow := func() {
		_ = shadowDB.Close()
		_ = os.Remove(rebuildPath)
		_ = os.Remove(rebuildPath + "-wal")
		_ = os.Remove(rebuildPath + "-shm")
	}

	if _, err := shadowDB.ExecContext(ctx, schemaSQL); err != nil {
		cleanupShadow()
		return 0, fmt.Errorf("shadow init schema: %w", err)
	}

	// Preserve existing checkpoints & trend_snapshots from live readDB.
	s.copyMetadataToShadow(ctx, shadowDB)

	var total int64
	batch := make([]*model.SignalItem, 0, 1000)
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		if err := upsertBatchTx(ctx, shadowDB, batch, nil); err != nil {
			return err
		}
		total += int64(len(batch))
		batch = batch[:0]
		return nil
	}

	if err := arch.WalkAllItems(func(it *model.SignalItem) error {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		batch = append(batch, it)
		if len(batch) >= 1000 {
			return flush()
		}
		return nil
	}); err != nil {
		cleanupShadow()
		return 0, fmt.Errorf("shadow walk items: %w", err)
	}
	if err := flush(); err != nil {
		cleanupShadow()
		return 0, err
	}

	// Step 2: Integrity check + FTS5 integrity-check.
	var integrity string
	if err := shadowDB.QueryRowContext(ctx, `PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		cleanupShadow()
		return 0, fmt.Errorf("shadow integrity_check failed: %v (%s)", err, integrity)
	}
	if _, err := shadowDB.ExecContext(ctx, `INSERT INTO fts_items(fts_items) VALUES('integrity-check')`); err != nil {
		cleanupShadow()
		return 0, fmt.Errorf("shadow fts5 integrity-check failed: %w", err)
	}

	// Step 3: Briefly pause live writes, catch up recent tails, checkpoint WAL, and swap.
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	if _, recent, rerr := arch.RecoverRecentTails(1); rerr == nil && len(recent) > 0 {
		_ = upsertBatchTx(ctx, shadowDB, recent, nil)
	}
	_, _ = shadowDB.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`)
	_ = shadowDB.Close()
	_ = os.Remove(rebuildPath + "-wal")
	_ = os.Remove(rebuildPath + "-shm")

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.readDB != nil {
		_ = s.readDB.Close()
	}
	if s.writeDB != nil {
		_ = s.writeDB.Close()
	}
	_ = os.Remove(s.dbPath + "-wal")
	_ = os.Remove(s.dbPath + "-shm")

	if err := os.Rename(rebuildPath, s.dbPath); err != nil {
		// Reopen old DB if rename failed
		wdb, rdb, _ := openPoolPair(s.dbPath)
		s.writeDB, s.readDB = wdb, rdb
		return 0, fmt.Errorf("shadow atomic swap failed: %w", err)
	}

	wdb, rdb, err := openPoolPair(s.dbPath)
	if err != nil {
		return total, fmt.Errorf("reopen swapped db: %w", err)
	}
	s.writeDB, s.readDB = wdb, rdb
	return total, nil
}

func (s *Store) copyMetadataToShadow(ctx context.Context, shadowDB *sql.DB) {
	s.mu.RLock()
	rdb := s.readDB
	s.mu.RUnlock()
	if rdb == nil {
		return
	}
	if rows, err := rdb.QueryContext(ctx, `SELECT source_id, cursor, etag, last_modified, watermark_unix, last_run_id, extra_json, updated_at FROM source_checkpoints`); err == nil {
		defer rows.Close()
		for rows.Next() {
			var sid, cur, etag, lm, runID, extra, upd string
			var wm int64
			if rows.Scan(&sid, &cur, &etag, &lm, &wm, &runID, &extra, &upd) == nil {
				_, _ = shadowDB.ExecContext(ctx, `INSERT OR REPLACE INTO source_checkpoints VALUES (?,?,?,?,?,?,?,?)`, sid, cur, etag, lm, wm, runID, extra, upd)
			}
		}
	}
	if rows, err := rdb.QueryContext(ctx, `SELECT topic_id, bucket_date, effective_volume, raw_count, cluster_count, resonance, sentiment_shrunk, momentum, computed_at FROM trend_snapshots`); err == nil {
		defer rows.Close()
		for rows.Next() {
			var tid, bdate, comp string
			var ev, res, sent, mom float64
			var rc, cc int
			if rows.Scan(&tid, &bdate, &ev, &rc, &cc, &res, &sent, &mom, &comp) == nil {
				_, _ = shadowDB.ExecContext(ctx, `INSERT OR REPLACE INTO trend_snapshots VALUES (?,?,?,?,?,?,?,?,?)`, tid, bdate, ev, rc, cc, res, sent, mom, comp)
			}
		}
	}
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
