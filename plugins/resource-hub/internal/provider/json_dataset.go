package provider

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

type poetryRecord struct {
	ID         string   `json:"id"`
	Title      string   `json:"title"`
	Author     string   `json:"author"`
	Paragraphs []string `json:"paragraphs"`
	Collection string   `json:"collection,omitempty"`
}

type discoveredShard struct {
	Path       string
	SHA        string
	Collection string
}

// FullIndexController is optionally implemented by providers supporting incremental
// multi-shard full indexing with live progress (e.g. Chinese Poetry Tang+Song corpus).
type FullIndexController interface {
	FullIndexStatus() domain.FullIndexStatus
	SetFullIndexEnabled(enabled bool) (domain.FullIndexStatus, error)
	StartFullIndex() (domain.FullIndexStatus, error)
	PauseFullIndex() domain.FullIndexStatus
	RunFullIndexSync(ctx context.Context) (domain.FullIndexStatus, error)
}

type JSONDatasetProvider struct {
	cfg    domain.SourceConfig
	rc     RuntimeContext
	client *http.Client

	dbMu sync.Mutex
	db   *sql.DB

	idxMu     sync.Mutex
	idxCancel context.CancelFunc
	idxRun    bool
	status    domain.FullIndexStatus
}

func NewJSONDatasetProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	p := &JSONDatasetProvider{
		cfg:    cfg,
		rc:     rc,
		client: rc.NewHTTPClient(cfg),
		status: domain.FullIndexStatus{
			ProviderID: cfg.ID,
			Supported:  isFullIndexSupported(cfg),
			State:      "idle",
		},
	}
	if err := p.openDB(); err != nil {
		return nil, err
	}
	p.refreshStatusFromDB()
	return p, nil
}

func isFullIndexSupported(cfg domain.SourceConfig) bool {
	if strings.EqualFold(strings.TrimSpace(cfg.Options["fullIndexSupported"]), "true") {
		return true
	}
	return strings.TrimSpace(cfg.Options["discoveryTreePath"]) != "" || strings.TrimSpace(cfg.Options["discoveryDirs"]) != ""
}

func (p *JSONDatasetProvider) dbPath() (string, error) {
	if p.rc.Layout.Indexes == "" {
		return ":memory:", nil
	}
	return security.SafeJoin(p.rc.Layout.Indexes, p.cfg.ID+".poetry.db")
}

func (p *JSONDatasetProvider) openDB() error {
	path, err := p.dbPath()
	if err != nil {
		return err
	}
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			return err
		}
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return fmt.Errorf("open poetry index db: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		`PRAGMA journal_mode=WAL;`,
		`PRAGMA synchronous=NORMAL;`,
		`PRAGMA busy_timeout=5000;`,
		`PRAGMA temp_store=FILE;`,
		`PRAGMA cache_size=-8000;`, // ~8 MiB SQLite page cache cap to keep RSS well under 256 MiB
	}
	for _, pr := range pragmas {
		_, _ = db.Exec(pr)
	}

	stmts := []string{
		`CREATE TABLE IF NOT EXISTS poetry_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS poetry_shards (
			path TEXT PRIMARY KEY,
			sha TEXT NOT NULL DEFAULT '',
			collection TEXT NOT NULL DEFAULT '',
			item_count INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'pending',
			synced_at TEXT NOT NULL DEFAULT '',
			last_error TEXT NOT NULL DEFAULT ''
		);`,
		`CREATE TABLE IF NOT EXISTS poetry_items (
			id TEXT PRIMARY KEY,
			shard_path TEXT NOT NULL,
			title TEXT NOT NULL,
			author TEXT NOT NULL DEFAULT '',
			collection TEXT NOT NULL DEFAULT '',
			paragraphs_json TEXT NOT NULL,
			search_text TEXT NOT NULL
		);`,
		`CREATE INDEX IF NOT EXISTS idx_poetry_items_shard ON poetry_items(shard_path);`,
		`CREATE INDEX IF NOT EXISTS idx_poetry_items_title ON poetry_items(title);`,
		`CREATE INDEX IF NOT EXISTS idx_poetry_items_author ON poetry_items(author);`,
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			_ = db.Close()
			return fmt.Errorf("init poetry index schema: %w", err)
		}
	}
	p.db = db
	return nil
}

func (p *JSONDatasetProvider) Close() error {
	p.PauseFullIndex()
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db != nil {
		err := p.db.Close()
		p.db = nil
		return err
	}
	return nil
}

func (p *JSONDatasetProvider) getMeta(key string) string {
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return ""
	}
	var val string
	_ = p.db.QueryRow(`SELECT value FROM poetry_meta WHERE key = ?`, key).Scan(&val)
	return val
}

func (p *JSONDatasetProvider) setMeta(key, val string) error {
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return nil
	}
	_, err := p.db.Exec(`INSERT OR REPLACE INTO poetry_meta(key, value) VALUES (?, ?)`, key, val)
	return err
}

func (p *JSONDatasetProvider) refreshStatusFromDB() {
	p.dbMu.Lock()
	var discovered, completed, failed, totalItems int
	var enabledStr, savedState, lastErr, updatedStr string
	if p.db != nil {
		_ = p.db.QueryRow(`SELECT COUNT(*) FROM poetry_shards`).Scan(&discovered)
		_ = p.db.QueryRow(`SELECT COUNT(*) FROM poetry_shards WHERE status = 'done'`).Scan(&completed)
		_ = p.db.QueryRow(`SELECT COUNT(*) FROM poetry_shards WHERE status = 'error'`).Scan(&failed)
		_ = p.db.QueryRow(`SELECT COUNT(*) FROM poetry_items`).Scan(&totalItems)
		_ = p.db.QueryRow(`SELECT value FROM poetry_meta WHERE key = 'full_index_enabled'`).Scan(&enabledStr)
		_ = p.db.QueryRow(`SELECT value FROM poetry_meta WHERE key = 'full_index_state'`).Scan(&savedState)
		_ = p.db.QueryRow(`SELECT value FROM poetry_meta WHERE key = 'full_index_last_error'`).Scan(&lastErr)
		_ = p.db.QueryRow(`SELECT value FROM poetry_meta WHERE key = 'full_index_updated_at'`).Scan(&updatedStr)
	}
	p.dbMu.Unlock()

	p.idxMu.Lock()
	defer p.idxMu.Unlock()
	p.status.ProviderID = p.cfg.ID
	p.status.Supported = isFullIndexSupported(p.cfg)
	p.status.Enabled = enabledStr == "true"
	p.status.DiscoveredShards = discovered
	p.status.CompletedShards = completed
	p.status.FailedShards = failed
	p.status.TotalItems = totalItems
	if !p.idxRun {
		if savedState == "indexing" || savedState == "discovering" {
			// Interrupted before restart: mark paused so user can resume incrementally.
			p.status.State = "paused"
		} else if savedState != "" {
			p.status.State = savedState
		} else if discovered > 0 && completed == discovered {
			p.status.State = "completed"
		} else {
			p.status.State = "idle"
		}
		p.status.LastError = lastErr
	}
	if updatedStr != "" {
		if t, err := time.Parse(time.RFC3339Nano, updatedStr); err == nil {
			p.status.UpdatedAt = &t
		}
	}
}

func (p *JSONDatasetProvider) FullIndexStatus() domain.FullIndexStatus {
	p.refreshStatusFromDB()
	p.idxMu.Lock()
	defer p.idxMu.Unlock()
	cp := p.status
	return cp
}

func (p *JSONDatasetProvider) SetFullIndexEnabled(enabled bool) (domain.FullIndexStatus, error) {
	if !isFullIndexSupported(p.cfg) {
		return p.FullIndexStatus(), domain.ErrBadRequest("FULL_INDEX_UNSUPPORTED", "该来源未配置全量分片自动发现能力")
	}
	val := "false"
	if enabled {
		val = "true"
	}
	if err := p.setMeta("full_index_enabled", val); err != nil {
		return p.FullIndexStatus(), err
	}
	if !enabled {
		p.PauseFullIndex()
	}
	return p.FullIndexStatus(), nil
}

func (p *JSONDatasetProvider) StartFullIndex() (domain.FullIndexStatus, error) {
	if !isFullIndexSupported(p.cfg) {
		return p.FullIndexStatus(), domain.ErrBadRequest("FULL_INDEX_UNSUPPORTED", "该来源未配置全量分片自动发现能力")
	}
	if err := p.setMeta("full_index_enabled", "true"); err != nil {
		return p.FullIndexStatus(), err
	}
	p.idxMu.Lock()
	if p.idxRun {
		st := p.status
		p.idxMu.Unlock()
		return st, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.idxCancel = cancel
	p.idxRun = true
	p.status.Enabled = true
	p.status.State = "discovering"
	p.status.LastError = ""
	now := time.Now().UTC()
	p.status.UpdatedAt = &now
	p.idxMu.Unlock()

	_ = p.setMeta("full_index_state", "discovering")
	_ = p.setMeta("full_index_last_error", "")
	_ = p.setMeta("full_index_updated_at", now.Format(time.RFC3339Nano))

	go func() {
		_, _ = p.runFullIndexLoop(ctx)
	}()

	return p.FullIndexStatus(), nil
}

func (p *JSONDatasetProvider) PauseFullIndex() domain.FullIndexStatus {
	p.idxMu.Lock()
	cancel := p.idxCancel
	wasRunning := p.idxRun
	p.idxCancel = nil
	p.idxRun = false
	if wasRunning {
		p.status.State = "paused"
		p.status.CurrentShard = ""
		now := time.Now().UTC()
		p.status.UpdatedAt = &now
	}
	p.idxMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if wasRunning {
		_ = p.setMeta("full_index_state", "paused")
		_ = p.setMeta("full_index_updated_at", time.Now().UTC().Format(time.RFC3339Nano))
	}
	return p.FullIndexStatus()
}

// RunFullIndexSync executes shard auto-discovery and incremental indexing synchronously
// (useful for deterministic tests and CLI tooling).
func (p *JSONDatasetProvider) RunFullIndexSync(ctx context.Context) (domain.FullIndexStatus, error) {
	if !isFullIndexSupported(p.cfg) {
		return p.FullIndexStatus(), domain.ErrBadRequest("FULL_INDEX_UNSUPPORTED", "该来源未配置全量分片自动发现能力")
	}
	_ = p.setMeta("full_index_enabled", "true")
	p.idxMu.Lock()
	if p.idxRun {
		p.idxMu.Unlock()
		return p.FullIndexStatus(), domain.ErrConflict("FULL_INDEX_RUNNING", "全量索引任务已在运行中")
	}
	p.idxRun = true
	p.status.Enabled = true
	p.status.State = "discovering"
	p.status.LastError = ""
	p.idxMu.Unlock()
	return p.runFullIndexLoop(ctx)
}

func (p *JSONDatasetProvider) runFullIndexLoop(ctx context.Context) (domain.FullIndexStatus, error) {
	defer func() {
		p.idxMu.Lock()
		p.idxRun = false
		p.idxCancel = nil
		p.status.CurrentShard = ""
		p.idxMu.Unlock()
	}()

	setState := func(state, currentShard, lastErr string) {
		now := time.Now().UTC()
		p.idxMu.Lock()
		p.status.State = state
		p.status.CurrentShard = currentShard
		p.status.LastError = lastErr
		p.status.UpdatedAt = &now
		p.idxMu.Unlock()
		_ = p.setMeta("full_index_state", state)
		_ = p.setMeta("full_index_last_error", lastErr)
		_ = p.setMeta("full_index_updated_at", now.Format(time.RFC3339Nano))
	}

	// Step 1: Auto-discover all Tang/Song shards.
	setState("discovering", "", "")
	shards, err := p.discoverShards(ctx)
	if err != nil {
		if ctx.Err() != nil {
			setState("paused", "", "全量索引已暂停")
			return p.FullIndexStatus(), ctx.Err()
		}
		setState("error", "", err.Error())
		return p.FullIndexStatus(), err
	}
	if err := p.upsertDiscoveredShards(shards); err != nil {
		setState("error", "", err.Error())
		return p.FullIndexStatus(), err
	}

	// Step 2: Incrementally index only shards not yet marked 'done'.
	pending, err := p.listPendingShards()
	if err != nil {
		setState("error", "", err.Error())
		return p.FullIndexStatus(), err
	}
	if len(pending) == 0 {
		setState("completed", "", "")
		return p.FullIndexStatus(), nil
	}

	delay := p.shardDelay()
	dsVersion := p.datasetVersion()
	setState("indexing", "", "")

	archive := p.officialArchive()
	if archive != nil {
		defer archive.Close()
	}
	for i, sh := range pending {
		if ctx.Err() != nil {
			setState("paused", "", "全量索引已暂停，可随时增量恢复")
			return p.FullIndexStatus(), ctx.Err()
		}
		var cached []byte
		if archive != nil {
			cached = verifiedShard(&archive.Reader, sh, p.cfg.Limits.WithDefaults().MaxResponseBytes)
		}
		if cached == nil && i > 0 && delay > 0 {
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				setState("paused", "", "全量索引已暂停，可随时增量恢复")
				return p.FullIndexStatus(), ctx.Err()
			case <-timer.C:
			}
		}

		setState("indexing", sh.Path, "")
		var count int
		var rateLimited bool
		var fetchErr error
		if cached != nil {
			count, rateLimited, fetchErr = p.indexShard(ctx, sh, dsVersion, cached)
		} else {
			count, rateLimited, fetchErr = p.fetchAndIndexSingleShard(ctx, sh, dsVersion, true)
		}
		if fetchErr != nil {
			if ctx.Err() != nil {
				setState("paused", "", "全量索引已暂停，可随时增量恢复")
				return p.FullIndexStatus(), ctx.Err()
			}
			p.markShardError(sh.Path, fetchErr.Error())
			if rateLimited {
				msg := "触发上游 API 频率限制，已保留已完成分片，可稍后增量恢复: " + fetchErr.Error()
				setState("paused", "", msg)
				return p.FullIndexStatus(), fetchErr
			}
			setState("error", sh.Path, fetchErr.Error())
			return p.FullIndexStatus(), fetchErr
		}
		p.markShardDone(sh.Path, sh.SHA, count)
		p.refreshStatusFromDB()
	}

	setState("completed", "", "")
	return p.FullIndexStatus(), nil
}

func (p *JSONDatasetProvider) shardDelay() time.Duration {
	if raw := strings.TrimSpace(p.cfg.Options["shardDelayMs"]); raw != "" {
		if ms, err := strconv.Atoi(raw); err == nil && ms >= 0 {
			if ms > 10000 {
				ms = 10000
			}
			return time.Duration(ms) * time.Millisecond
		}
	}
	if p.rc.AllowHTTPForTest {
		return 0
	}
	rps := p.cfg.Limits.WithDefaults().RPS
	if rps <= 0 {
		rps = 1
	}
	return time.Second / time.Duration(rps)
}

func (p *JSONDatasetProvider) datasetVersion() string {
	v := strings.TrimSpace(p.cfg.Options["datasetVersion"])
	if v == "" {
		return "v1"
	}
	return v
}

func (p *JSONDatasetProvider) shardRegex() *regexp.Regexp {
	pat := strings.TrimSpace(p.cfg.Options["shardPattern"])
	if pat == "" {
		pat = `^(全唐诗/poet\.(tang|song)\.\d+\.json|宋词/ci\.song\.\d+\.json)$`
	}
	re, err := regexp.Compile(pat)
	if err != nil {
		return regexp.MustCompile(`\.json$`)
	}
	return re
}

func (p *JSONDatasetProvider) discoverShards(ctx context.Context) ([]discoveredShard, error) {
	re := p.shardRegex()
	var found []discoveredShard

	// Strategy 1: Git Tree API (single API request for all shards + blob SHAs).
	if treePath := strings.TrimSpace(p.cfg.Options["discoveryTreePath"]); treePath != "" {
		treeURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, treePath, map[string]string{"recursive": "1"}, nil)
		if err == nil {
			shards, truncated, treeErr := p.discoverFromGitTree(ctx, treeURL, re)
			if treeErr == nil && len(shards) > 0 && !truncated {
				found = shards
			}
		}
	}

	// Strategy 2: Fallback to GitHub Contents API per directory (e.g. 全唐诗, 宋词).
	if len(found) == 0 {
		dirsRaw := strings.TrimSpace(p.cfg.Options["discoveryDirs"])
		if dirsRaw == "" {
			return nil, domain.ErrUpstream("DISCOVERY_FAILED", "未能发现任何唐宋诗词分片", true, nil)
		}
		contentsPrefix := strings.TrimSpace(p.cfg.Options["discoveryContentsPrefix"])
		if contentsPrefix == "" {
			// Derive from default cfg.Path like /repos/owner/repo/contents/...
			if idx := strings.Index(p.cfg.Path, "/contents/"); idx >= 0 {
				contentsPrefix = p.cfg.Path[:idx+len("/contents")]
			}
		}
		for _, dir := range strings.Split(dirsRaw, ",") {
			dir = strings.TrimSpace(dir)
			if dir == "" {
				continue
			}
			dirPath := "/" + strings.TrimLeft(dir, "/")
			if contentsPrefix != "" {
				dirPath = strings.TrimRight(contentsPrefix, "/") + "/" + strings.TrimLeft(dir, "/")
			}
			dirURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, dirPath, nil, nil)
			if err != nil {
				return nil, err
			}
			dirShards, err := p.discoverFromDirListing(ctx, dirURL, dir, re)
			if err != nil {
				return nil, err
			}
			found = append(found, dirShards...)
		}
	}

	if len(found) == 0 {
		return nil, domain.ErrUpstream("NO_SHARDS_DISCOVERED", "未匹配到任何诗词分片文件", false, nil)
	}

	sort.Slice(found, func(i, j int) bool {
		return shardSortKey(found[i].Path) < shardSortKey(found[j].Path)
	})
	return found, nil
}

func shardSortKey(p string) string {
	// Order: 全唐诗 poet.tang.* -> 全唐诗 poet.song.* -> 宋词 ci.song.*, numerically by shard number.
	group := "9"
	switch {
	case strings.Contains(p, "poet.tang."):
		group = "1"
	case strings.Contains(p, "poet.song."):
		group = "2"
	case strings.Contains(p, "ci.song."):
		group = "3"
	}
	numRe := regexp.MustCompile(`\.(\d+)\.json$`)
	if m := numRe.FindStringSubmatch(p); len(m) == 2 {
		if n, err := strconv.Atoi(m[1]); err == nil {
			return fmt.Sprintf("%s-%09d-%s", group, n, p)
		}
	}
	return group + "-999999999-" + p
}

func (p *JSONDatasetProvider) discoverFromGitTree(ctx context.Context, treeURL string, re *regexp.Regexp) ([]discoveredShard, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, treeURL, nil)
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.3")
	resp, err := p.client.Do(req)
	if err != nil {
		return nil, false, domain.ErrUpstream("DISCOVERY_FETCH_FAILED", "拉取诗词分片目录树失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, false, domain.ErrUpstream("DISCOVERY_HTTP_ERROR",
			fmt.Sprintf("目录树接口返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500 || resp.StatusCode == 429, nil)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, p.cfg.Limits.WithDefaults().MaxResponseBytes+1))
	if err != nil {
		return nil, false, err
	}
	var tree struct {
		SHA       string `json:"sha"`
		Truncated bool   `json:"truncated"`
		Tree      []struct {
			Path string `json:"path"`
			Type string `json:"type"`
			SHA  string `json:"sha"`
		} `json:"tree"`
	}
	if err := json.Unmarshal(body, &tree); err != nil {
		return nil, false, err
	}
	var out []discoveredShard
	for _, entry := range tree.Tree {
		if entry.Type != "blob" {
			continue
		}
		if !re.MatchString(entry.Path) {
			continue
		}
		out = append(out, discoveredShard{
			Path:       entry.Path,
			SHA:        entry.SHA,
			Collection: inferShardCollection(entry.Path),
		})
	}
	return out, tree.Truncated, nil
}

func (p *JSONDatasetProvider) discoverFromDirListing(ctx context.Context, dirURL, dirName string, re *regexp.Regexp) ([]discoveredShard, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dirURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.3")
	resp, err := p.client.Do(req)
	if err != nil {
		return nil, domain.ErrUpstream("DISCOVERY_FETCH_FAILED", "拉取分片目录失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, domain.ErrUpstream("DISCOVERY_HTTP_ERROR",
			fmt.Sprintf("目录接口返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500 || resp.StatusCode == 429, nil)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, p.cfg.Limits.WithDefaults().MaxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	var entries []struct {
		Name string `json:"name"`
		Path string `json:"path"`
		SHA  string `json:"sha"`
		Type string `json:"type"`
	}
	if err := json.Unmarshal(body, &entries); err != nil {
		return nil, domain.ErrUpstream("DISCOVERY_DECODE_FAILED", "解析分片目录失败", false, err)
	}
	var out []discoveredShard
	for _, e := range entries {
		if e.Type != "" && e.Type != "file" {
			continue
		}
		rel := e.Path
		if rel == "" {
			rel = dirName + "/" + e.Name
		}
		if !re.MatchString(rel) {
			continue
		}
		out = append(out, discoveredShard{
			Path:       rel,
			SHA:        e.SHA,
			Collection: inferShardCollection(rel),
		})
	}
	return out, nil
}

func inferShardCollection(shardPath string) string {
	switch {
	case strings.Contains(shardPath, "poet.tang."):
		return "全唐诗"
	case strings.Contains(shardPath, "poet.song."):
		return "全宋诗"
	case strings.Contains(shardPath, "ci.song."):
		return "全宋词"
	default:
		if idx := strings.Index(shardPath, "/"); idx > 0 {
			return shardPath[:idx]
		}
		return ""
	}
}

func (p *JSONDatasetProvider) upsertDiscoveredShards(shards []discoveredShard) error {
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return fmt.Errorf("poetry db not open")
	}
	tx, err := p.db.Begin()
	if err != nil {
		return err
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	for _, sh := range shards {
		var existingSHA, existingStatus string
		err := tx.QueryRow(`SELECT sha, status FROM poetry_shards WHERE path = ?`, sh.Path).Scan(&existingSHA, &existingStatus)
		if err == sql.ErrNoRows {
			if _, err := tx.Exec(`INSERT INTO poetry_shards(path, sha, collection, status) VALUES (?, ?, ?, 'pending')`,
				sh.Path, sh.SHA, sh.Collection); err != nil {
				return err
			}
		} else if err == nil {
			// Preserve 'done' if SHA matches (or if both SHAs are empty).
			if existingStatus == "done" && (sh.SHA == "" || existingSHA == sh.SHA) {
				continue
			}
			if _, err := tx.Exec(`UPDATE poetry_shards SET sha = ?, collection = ?, status = 'pending', last_error = '' WHERE path = ?`,
				sh.SHA, sh.Collection, sh.Path); err != nil {
				return err
			}
		} else {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	tx = nil
	return nil
}

func (p *JSONDatasetProvider) listPendingShards() ([]discoveredShard, error) {
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return nil, nil
	}
	rows, err := p.db.Query(`SELECT path, sha, collection FROM poetry_shards WHERE status != 'done' ORDER BY path`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []discoveredShard
	for rows.Next() {
		var sh discoveredShard
		if err := rows.Scan(&sh.Path, &sh.SHA, &sh.Collection); err == nil {
			out = append(out, sh)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return shardSortKey(out[i].Path) < shardSortKey(out[j].Path)
	})
	return out, nil
}

func (p *JSONDatasetProvider) markShardDone(shardPath, sha string, count int) {
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return
	}
	_, _ = p.db.Exec(`INSERT OR REPLACE INTO poetry_shards(path, sha, collection, item_count, status, synced_at, last_error)
		VALUES (?, ?, COALESCE((SELECT collection FROM poetry_shards WHERE path = ?), ?), ?, 'done', ?, '')`,
		shardPath, sha, shardPath, inferShardCollection(shardPath), count, time.Now().UTC().Format(time.RFC3339Nano))
}

func (p *JSONDatasetProvider) markShardError(shardPath, errMsg string) {
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return
	}
	_, _ = p.db.Exec(`UPDATE poetry_shards SET status = 'error', last_error = ? WHERE path = ?`, errMsg, shardPath)
}

func (p *JSONDatasetProvider) buildShardURL(shardPath string, useRaw bool) (string, error) {
	if useRaw {
		if rawBase := strings.TrimSpace(p.cfg.Options["rawBaseUrl"]); rawBase != "" {
			u, err := url.Parse(rawBase)
			if err != nil {
				return "", err
			}
			cleanRel := strings.TrimLeft(shardPath, "/")
			u.Path = strings.TrimRight(u.Path, "/") + "/" + cleanRel
			policy := security.NetworkPolicy{
				AllowedHosts:          p.cfg.AllowedHosts,
				AllowHTTPForTest:      p.rc.AllowHTTPForTest,
				AllowPrivateIPForTest: p.rc.AllowPrivateIPForTest,
			}
			if _, err := security.ValidateURL(u.String(), policy); err != nil {
				return "", err
			}
			return u.String(), nil
		}
	}
	return BuildEncodedQueryURL(p.cfg.BaseURL, shardPath, p.cfg.Query, nil)
}

func canonicalShardKey(shardPath string) string {
	p := strings.TrimSpace(shardPath)
	if idx := strings.Index(p, "/contents/"); idx >= 0 {
		p = p[idx+len("/contents/"):]
	}
	return strings.TrimLeft(p, "/")
}

func (p *JSONDatasetProvider) fetchAndIndexSingleShard(ctx context.Context, sh discoveredShard, dsVersion string, useRaw bool) (int, bool, error) {
	reqURL, err := p.buildShardURL(sh.Path, useRaw)
	if err != nil {
		return 0, false, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return 0, false, err
	}
	req.Header.Set("Accept", "application/json")
	for k, v := range p.cfg.Headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.3")

	resp, err := p.client.Do(req)
	if err != nil {
		return 0, false, domain.ErrUpstream("DATASET_FETCH_FAILED", "拉取 JSON 数据集失败", true, err)
	}
	if resp.StatusCode == http.StatusTooManyRequests || (resp.StatusCode == http.StatusForbidden && resp.Header.Get("X-RateLimit-Remaining") == "0") {
		_ = resp.Body.Close()
		return 0, true, domain.ErrUpstream("DATASET_RATE_LIMITED",
			fmt.Sprintf("数据集接口限流 (HTTP %d)", resp.StatusCode), true, nil)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return 0, false, domain.ErrUpstream("DATASET_HTTP_ERROR",
			fmt.Sprintf("数据集接口返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500 || resp.StatusCode == 429, nil)
	}

	limits := p.cfg.Limits.WithDefaults()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limits.MaxResponseBytes+1))
	_ = resp.Body.Close()
	if err != nil {
		return 0, false, err
	}
	if int64(len(body)) > limits.MaxResponseBytes {
		return 0, false, domain.ErrUpstream("RESPONSE_TOO_LARGE", "数据集分片超出大小限制", false, nil)
	}

	return p.indexShard(ctx, sh, dsVersion, body)
}
func (p *JSONDatasetProvider) indexShard(ctx context.Context, sh discoveredShard, dsVersion string, body []byte) (int, bool, error) {
	shardKey := canonicalShardKey(sh.Path)
	var rawItems []struct {
		ID         string   `json:"id"`
		Title      string   `json:"title"`
		Rhythmic   string   `json:"rhythmic"`
		Author     string   `json:"author"`
		Paragraphs []string `json:"paragraphs"`
		Content    []string `json:"content"`
		Collection string   `json:"collection"`
		Chapter    string   `json:"chapter"`
		Section    string   `json:"section"`
	}
	if err := json.Unmarshal(body, &rawItems); err != nil {
		return 0, false, domain.ErrUpstream("DATASET_DECODE_FAILED", "解析 JSON 数据集失败", false, err)
	}
	body = nil // release raw response bytes immediately

	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return 0, false, fmt.Errorf("poetry db not open")
	}
	tx, err := p.db.Begin()
	if err != nil {
		return 0, false, err
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	if _, err := tx.Exec(`DELETE FROM poetry_items WHERE shard_path = ?`, shardKey); err != nil {
		return 0, false, err
	}
	stmt, err := tx.Prepare(`INSERT OR REPLACE INTO poetry_items(id, shard_path, title, author, collection, paragraphs_json, search_text) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return 0, false, err
	}
	defer stmt.Close()

	shardSlug := security.SanitizeFilename(shardKey)
	seen := make(map[string]bool, len(rawItems))
	count := 0
	for i, it := range rawItems {
		if err := ctx.Err(); err != nil {
			return 0, false, err
		}
		title := strings.TrimSpace(it.Title)
		if title == "" {
			title = strings.TrimSpace(it.Rhythmic)
		}
		paras := it.Paragraphs
		if len(paras) == 0 && len(it.Content) > 0 {
			paras = it.Content
		}
		if title == "" && len(paras) == 0 {
			continue
		}
		col := strings.TrimSpace(it.Collection)
		if col == "" {
			parts := make([]string, 0, 2)
			if c := strings.TrimSpace(it.Chapter); c != "" {
				parts = append(parts, c)
			}
			if s := strings.TrimSpace(it.Section); s != "" {
				parts = append(parts, s)
			}
			col = strings.Join(parts, "·")
		}
		if col == "" {
			col = sh.Collection
		}
		id := strings.TrimSpace(it.ID)
		if id == "" {
			id = fmt.Sprintf("%s-%s-%d", dsVersion, shardSlug, i+1)
		}
		if seen[id] {
			id = fmt.Sprintf("%s-%d", id, i+1)
		}
		seen[id] = true

		parasJSON, err := json.Marshal(paras)
		if err != nil {
			return 0, false, err
		}
		author := strings.TrimSpace(it.Author)
		searchText := strings.ToLower(title + " " + author + " " + col + " " + strings.Join(paras, " "))
		if _, err := stmt.Exec(id, shardKey, title, author, col, string(parasJSON), searchText); err != nil {
			return 0, false, err
		}
		count++
	}

	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	tx = nil
	return count, false, nil
}

func (p *JSONDatasetProvider) Info() domain.ProviderInfo {
	var fi *domain.FullIndexStatus
	if isFullIndexSupported(p.cfg) {
		st := p.FullIndexStatus()
		fi = &st
	}
	return domain.ProviderInfo{
		ID:            p.cfg.ID,
		Name:          p.cfg.Name,
		Description:   p.cfg.Description,
		Adapter:       p.cfg.Adapter,
		Enabled:       p.cfg.Enabled,
		Builtin:       p.cfg.Builtin,
		ResourceTypes: p.cfg.ResourceTypes,
		Capabilities:  p.cfg.Capabilities,
		RightsStatus:  p.cfg.RightsStatus,
		License:       p.cfg.License,
		Limits:        p.cfg.Limits.WithDefaults(),
		AllowedHosts:  p.cfg.AllowedHosts,
		FullIndex:     fi,
	}
}

func (p *JSONDatasetProvider) shardPaths() []string {
	var paths []string
	if raw := strings.TrimSpace(p.cfg.Options["paths"]); raw != "" {
		for _, part := range strings.Split(raw, ",") {
			part = strings.TrimSpace(part)
			if part != "" {
				paths = append(paths, part)
			}
		}
	}
	if len(paths) == 0 && strings.TrimSpace(p.cfg.Path) != "" {
		paths = append(paths, strings.TrimSpace(p.cfg.Path))
	}
	// Bound static shard fan-out for default single/multi-shard sync.
	if len(paths) > 16 {
		paths = paths[:16]
	}
	return paths
}

// Sync synchronizes the default/configured static shard(s) (first shard by default so first search is fast).
func (p *JSONDatasetProvider) Sync(ctx context.Context) (domain.SyncResult, error) {
	paths := p.shardPaths()
	if len(paths) == 0 {
		return domain.SyncResult{}, domain.ErrBadRequest("MISSING_DATASET_PATH", "数据集未配置路径")
	}
	dsVersion := p.datasetVersion()
	totalCount := 0
	shardsLoaded := 0
	for _, shardPath := range paths {
		sh := discoveredShard{
			Path:       shardPath,
			Collection: inferShardCollection(shardPath),
		}
		n, _, err := p.fetchAndIndexSingleShard(ctx, sh, dsVersion, false)
		if err != nil {
			return domain.SyncResult{}, err
		}
		p.markShardDone(canonicalShardKey(sh.Path), sh.SHA, n)
		totalCount += n
		shardsLoaded++
	}

	now := time.Now().UTC()
	_ = p.setMeta("dataset_version", dsVersion)
	_ = p.setMeta("last_sync_at", now.Format(time.RFC3339Nano))

	// Report total items currently indexed in SQLite (preserving any full-indexed shards).
	allItems := p.totalItemCount()
	if allItems < totalCount {
		allItems = totalCount
	}
	return domain.SyncResult{
		ProviderID:  p.cfg.ID,
		ItemCount:   allItems,
		Updated:     true,
		SyncedAt:    now,
		Description: fmt.Sprintf("数据集 (%s) 已同步 %d 个分片，当前索引共 %d 首", dsVersion, shardsLoaded, allItems),
	}, nil
}

func (p *JSONDatasetProvider) totalItemCount() int {
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return 0
	}
	var n int
	_ = p.db.QueryRow(`SELECT COUNT(*) FROM poetry_items`).Scan(&n)
	return n
}

func (p *JSONDatasetProvider) ensureBaselineIndexed(ctx context.Context) error {
	if p.totalItemCount() > 0 {
		return nil
	}
	_, err := p.Sync(ctx)
	return err
}

func (p *JSONDatasetProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	if err := p.ensureBaselineIndexed(ctx); err != nil {
		return domain.SearchPage{}, err
	}

	kw := strings.ToLower(strings.TrimSpace(query.Keyword))
	offset, _ := strconv.Atoi(cursor)
	if offset < 0 {
		offset = 0
	}
	limit := query.Limit
	if limit <= 0 || limit > 100 {
		limit = 20
	}

	dsVersion := p.datasetVersion()

	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return domain.SearchPage{Items: []domain.Resource{}}, nil
	}

	var total int
	var rows *sql.Rows
	var err error
	if kw == "" {
		_ = p.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM poetry_items`).Scan(&total)
		rows, err = p.db.QueryContext(ctx,
			`SELECT id, title, author, collection, paragraphs_json FROM poetry_items ORDER BY rowid LIMIT ? OFFSET ?`,
			limit, offset)
	} else {
		like := "%" + escapeSQLiteLike(kw) + "%"
		_ = p.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM poetry_items WHERE search_text LIKE ? ESCAPE '\'`, like).Scan(&total)
		rows, err = p.db.QueryContext(ctx,
			`SELECT id, title, author, collection, paragraphs_json FROM poetry_items WHERE search_text LIKE ? ESCAPE '\' ORDER BY rowid LIMIT ? OFFSET ?`,
			like, limit, offset)
	}
	if err != nil {
		return domain.SearchPage{}, err
	}
	defer rows.Close()

	items := make([]domain.Resource, 0, limit)
	for rows.Next() {
		var rec poetryRecord
		var parasJSON string
		if err := rows.Scan(&rec.ID, &rec.Title, &rec.Author, &rec.Collection, &parasJSON); err != nil {
			continue
		}
		_ = json.Unmarshal([]byte(parasJSON), &rec.Paragraphs)
		items = append(items, p.toResource(rec, dsVersion))
	}

	nextCursor := ""
	if offset+len(items) < total {
		nextCursor = strconv.Itoa(offset + len(items))
	}
	return domain.SearchPage{
		Items:      items,
		NextCursor: nextCursor,
		Total:      total,
	}, nil
}

func escapeSQLiteLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}

func (p *JSONDatasetProvider) lookupByID(ctx context.Context, externalID string) (poetryRecord, bool, error) {
	if err := p.ensureBaselineIndexed(ctx); err != nil {
		return poetryRecord{}, false, err
	}
	p.dbMu.Lock()
	defer p.dbMu.Unlock()
	if p.db == nil {
		return poetryRecord{}, false, nil
	}
	var rec poetryRecord
	var parasJSON string
	err := p.db.QueryRowContext(ctx,
		`SELECT id, title, author, collection, paragraphs_json FROM poetry_items WHERE id = ?`, externalID).
		Scan(&rec.ID, &rec.Title, &rec.Author, &rec.Collection, &parasJSON)
	if err == sql.ErrNoRows {
		return poetryRecord{}, false, nil
	}
	if err != nil {
		return poetryRecord{}, false, err
	}
	_ = json.Unmarshal([]byte(parasJSON), &rec.Paragraphs)
	return rec, true, nil
}

func (p *JSONDatasetProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	rec, ok, err := p.lookupByID(ctx, externalID)
	if err != nil {
		return domain.Resource{}, err
	}
	if !ok {
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未在诗词数据集中找到该条目")
	}
	return p.toResource(rec, p.datasetVersion()), nil
}

// FormatPoemText formats title, author, and paragraphs while strictly preserving line breaks.
func FormatPoemText(rec poetryRecord) string {
	var b strings.Builder
	b.WriteString(rec.Title)
	b.WriteByte('\n')
	if rec.Author != "" {
		b.WriteString("作者：")
		b.WriteString(rec.Author)
		b.WriteByte('\n')
	}
	b.WriteByte('\n')
	for i, line := range rec.Paragraphs {
		if i > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(line)
	}
	b.WriteByte('\n')
	return b.String()
}

func (p *JSONDatasetProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	rec, ok, err := p.lookupByID(ctx, externalID)
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	if !ok {
		return domain.DownloadPlan{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "未找到诗词条目")
	}
	text := FormatPoemText(rec)
	filename := security.SanitizeFilename(rec.Title + "_" + rec.Author + ".txt")
	return domain.DownloadPlan{
		Kind:         "inline-text",
		InlineText:   text,
		Filename:     filename,
		MIME:         "text/plain; charset=utf-8",
		Encoding:     "utf-8",
		ExpectedSize: int64(len(text)),
		MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
	}, nil
}

func (p *JSONDatasetProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	count := p.totalItemCount()
	if count > 0 {
		return domain.HealthStatus{
			Healthy:   true,
			Status:    "ok",
			Message:   fmt.Sprintf("数据集索引就绪（%d 首）", count),
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	res, err := p.Sync(ctx)
	if err != nil {
		return domain.HealthStatus{
			Healthy:   false,
			Status:    "error",
			Message:   err.Error(),
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	return domain.HealthStatus{
		Healthy:   true,
		Status:    "ok",
		Message:   res.Description,
		LatencyMs: time.Since(start).Milliseconds(),
		CheckedAt: time.Now().UTC(),
	}
}

func (p *JSONDatasetProvider) toResource(rec poetryRecord, version string) domain.Resource {
	text := FormatPoemText(rec)
	var authors []string
	if rec.Author != "" {
		authors = []string{rec.Author}
	}
	resType := "poetry"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}
	edition := version
	if rec.Collection != "" {
		edition = rec.Collection
	}
	return domain.Resource{
		ID:         MakeResourceID(p.cfg.ID, rec.ID),
		SourceID:   p.cfg.ID,
		ExternalID: rec.ID,
		Type:       resType,
		Title:      rec.Title,
		Authors:    authors,
		Language:   "zh",
		Edition:    edition,
		GroupKey:   MakeGroupKey(rec.Title, authors, edition),
		DetailURL:  p.cfg.Options["detailBaseUrl"],
		Formats: []domain.Format{
			{
				FormatID:     "txt-utf8",
				Label:        "TXT (UTF-8)",
				MIME:         "text/plain; charset=utf-8",
				Encoding:     "utf-8",
				Size:         int64(len(text)),
				Downloadable: true,
				Previewable:  true,
			},
		},
		RightsStatus: p.cfg.RightsStatus,
		License:      p.cfg.License,
		Capabilities: p.cfg.Capabilities,
		Metadata: map[string]string{
			"datasetVersion": version,
			"collection":     rec.Collection,
		},
	}
}
