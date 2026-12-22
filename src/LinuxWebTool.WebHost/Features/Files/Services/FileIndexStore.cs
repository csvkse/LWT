using System.Text;
using Microsoft.Data.Sqlite;

namespace LinuxWebTool.WebHost.Features.Files.Services;

public sealed record FileIndexStateRow(
    string TargetKey, string ScopeKey, string RootPath, string PhysicalRoot, string TargetKind, int TargetPid,
    string Fingerprint, string State, long ActiveGeneration, long BuildingGeneration, long IndexedEntries,
    long ScannedEntries, long ExcludedEntries, DateTime? BuiltAtUtc, string? LastError, bool IncludeHidden, bool FtsEnabled);

public sealed record FileIndexQueryRow(string Name, string Path, string Dir, bool IsDirectory, long Size, DateTime ModifiedUtc, bool IsSymlink, string Extension, bool IsTextual);

public sealed record CrawledEntry(string Name, string Dir, string Path, bool IsDirectory, long Size, DateTime ModifiedUtc, bool IsSymlink, string Extension, bool IsTextual);

public sealed record FileIndexSearchSpec(
    string TargetKey, string ScopeKey, string RootPath, long Generation, string Query, bool QueryIsPath,
    bool CaseSensitive, string MatchMode, bool IncludeHidden, int Limit, int Offset, bool UseFts, string? SubtreeRoot = null);

/// <summary>
/// 独立 SQLite 文件名索引库：默认 WITHOUT ROWID B-tree（(name_lower, dir) 前缀/精确/包含），
/// 可选 FTS5 trigram 表并在启动时自检；短查询(<3)自动回退 B-tree LIKE。
/// 单写者由协调器串行，查询连接最多 2 条，每连接页缓存约 2 MiB。
/// </summary>
public sealed class FileIndexStore : IDisposable
{
    private const int SchemaVersion = 4;
    private readonly FileSearchOptions _options;
    private readonly string _dbPath;
    private readonly SemaphoreSlim _querySlots;
    private readonly object _ftsLock = new();
    private bool? _ftsAvailable;

    public bool FtsAvailable { get { lock (_ftsLock) return _ftsAvailable ??= ProbeFts(); } }

    public string DatabasePath => _dbPath;

    public FileIndexStore(FileSearchOptions options, DataPaths dataPaths)
    {
        _options = options;
        _dbPath = dataPaths.PathFor("file-search.db");
        _querySlots = new SemaphoreSlim(Math.Max(1, options.MaxQueryConnections));
        Initialize();
    }

    private SqliteConnection Open()
    {
        var cs = new SqliteConnectionStringBuilder
        {
            DataSource = _dbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Cache = SqliteCacheMode.Private,
            Pooling = false,
            DefaultTimeout = 5,
        }.ToString();
        var conn = new SqliteConnection(cs);
        conn.Open();
        using var pragma = conn.CreateCommand();
        pragma.CommandText = $"PRAGMA busy_timeout=5000;PRAGMA cache_size=-{Math.Max(512, _options.SqliteCacheKiB)};PRAGMA temp_store=FILE;PRAGMA case_sensitive_like=ON;";
        pragma.ExecuteNonQuery();
        return conn;
    }

    private void Initialize()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(_dbPath)!);
        using var conn = Open();
        using (var wal = conn.CreateCommand()) { wal.CommandText = "PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;"; wal.ExecuteNonQuery(); }
        string? version = null;
        using (var check = conn.CreateCommand()) { check.CommandText = "SELECT value FROM meta WHERE key='schema_version'"; try { version = check.ExecuteScalar() as string; } catch { } }
        if (version != SchemaVersion.ToString())
        {
            using var drop = conn.CreateCommand();
            drop.CommandText = "DROP TABLE IF EXISTS path_entry;DROP TABLE IF EXISTS search_dir;DROP TABLE IF EXISTS index_state;DROP TABLE IF EXISTS path_entry_fts;DROP TABLE IF EXISTS meta;";
            drop.ExecuteNonQuery();
        }
        using (var ddl = conn.CreateCommand())
        {
            ddl.CommandText = """
                CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS search_dir(
                    id INTEGER PRIMARY KEY, target_key TEXT,scope_key TEXT,root_path TEXT,generation INTEGER,
                    dir TEXT,dir_lower TEXT, UNIQUE(target_key,scope_key,root_path,generation,dir));
                CREATE TABLE IF NOT EXISTS path_entry(
                    dir_id INTEGER NOT NULL, name_lower TEXT NOT NULL, original TEXT NOT NULL,
                    name TEXT GENERATED ALWAYS AS (coalesce(nullif(original,''),name_lower)) VIRTUAL,
                    is_dir INTEGER, size INTEGER, mtime_utc INTEGER, is_textual INTEGER,
                    PRIMARY KEY(name_lower,dir_id,original)
                ) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS index_state(
                    target_key TEXT NOT NULL, scope_key TEXT NOT NULL, root_path TEXT NOT NULL,
                    physical_root TEXT NOT NULL DEFAULT '', target_kind TEXT NOT NULL DEFAULT 'container',
                    target_pid INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'idle', active_generation INTEGER NOT NULL DEFAULT 0,
                    building_generation INTEGER NOT NULL DEFAULT 0, indexed_entries INTEGER NOT NULL DEFAULT 0,
                    scanned_entries INTEGER NOT NULL DEFAULT 0, excluded_entries INTEGER NOT NULL DEFAULT 0,
                    built_at_utc TEXT, last_error TEXT, include_hidden INTEGER NOT NULL DEFAULT 1,
                    fts_enabled INTEGER NOT NULL DEFAULT 0, dirty_dir TEXT, updated_at TEXT NOT NULL,
                    PRIMARY KEY(target_key, scope_key, root_path)
                ) WITHOUT ROWID;
                INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', '4');
                """;
            ddl.ExecuteNonQuery();
        }
        if (!OperatingSystem.IsWindows()) try { File.SetUnixFileMode(_dbPath, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
        if (_options.EnableFts5 && FtsAvailable)
        {
            using var fts = conn.CreateCommand();
            fts.CommandText = """
                CREATE VIRTUAL TABLE IF NOT EXISTS path_entry_fts USING fts5(
                    target_key UNINDEXED, scope_key UNINDEXED, root_path UNINDEXED,
                    name_lower, path_lower, path UNINDEXED, generation UNINDEXED, tokenize='trigram');
                """;
            fts.ExecuteNonQuery();
        }
    }

    private bool ProbeFts()
    {
        try
        {
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "CREATE VIRTUAL TABLE temp.__lwt_fts_probe USING fts5(x, tokenize='trigram');DROP TABLE temp.__lwt_fts_probe;";
            cmd.ExecuteNonQuery();
            return true;
        }
        catch { return false; }
    }

    public List<FileIndexStateRow> ListStates(string targetKey, string scopeKey)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT target_key,scope_key,root_path,physical_root,target_kind,target_pid,fingerprint,state,
                   active_generation,building_generation,indexed_entries,scanned_entries,excluded_entries,
                   built_at_utc,last_error,include_hidden,fts_enabled
            FROM index_state WHERE target_key=$t AND scope_key=$s
            """;
        cmd.Parameters.AddWithValue("$t", targetKey); cmd.Parameters.AddWithValue("$s", scopeKey);
        var list = new List<FileIndexStateRow>();
        using var rd = cmd.ExecuteReader();
        while (rd.Read())
        {
            list.Add(new FileIndexStateRow(rd.GetString(0), rd.GetString(1), rd.GetString(2), rd.GetString(3), rd.GetString(4), rd.GetInt32(5),
                rd.GetString(6), rd.GetString(7), rd.GetInt64(8), rd.GetInt64(9), rd.GetInt64(10), rd.GetInt64(11), rd.GetInt64(12),
                DateTime.TryParse(rd.IsDBNull(13) ? null : rd.GetString(13), out var dt) ? dt : null,
                rd.IsDBNull(14) ? null : rd.GetString(14), rd.GetInt64(15) != 0, rd.GetInt64(16) != 0));
        }
        return list;
    }

    public FileIndexStateRow? GetState(string targetKey, string scopeKey, string root)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT target_key,scope_key,root_path,physical_root,target_kind,target_pid,fingerprint,state,
                   active_generation,building_generation,indexed_entries,scanned_entries,excluded_entries,
                   built_at_utc,last_error,include_hidden,fts_enabled
            FROM index_state WHERE target_key=$t AND scope_key=$s AND root_path=$r
            """;
        cmd.Parameters.AddWithValue("$t", targetKey); cmd.Parameters.AddWithValue("$s", scopeKey); cmd.Parameters.AddWithValue("$r", root);
        using var rd = cmd.ExecuteReader();
        if (!rd.Read()) return null;
        return ReadStateRow(rd);
    }

    /// <summary>查找覆盖指定路径的最近索引（精确匹配优先，其次最深且就绪的父目录索引）。</summary>
    public FileIndexStateRow? GetCoveringState(string targetKey, string scopeKey, string path)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT target_key,scope_key,root_path,physical_root,target_kind,target_pid,fingerprint,state,
                   active_generation,building_generation,indexed_entries,scanned_entries,excluded_entries,
                   built_at_utc,last_error,include_hidden,fts_enabled
            FROM index_state
            WHERE target_key=$t AND scope_key=$s
              AND (root_path='/' OR root_path=$p OR instr($p, root_path || '/')=1)
            ORDER BY CASE WHEN root_path=$p THEN 0 ELSE 1 END,
                     CASE WHEN state='ready' THEN 0 WHEN state='building' THEN 1 ELSE 2 END,
                     length(root_path) DESC
            LIMIT 1
            """;
        cmd.Parameters.AddWithValue("$t", targetKey);
        cmd.Parameters.AddWithValue("$s", scopeKey);
        cmd.Parameters.AddWithValue("$p", path);
        using var rd = cmd.ExecuteReader();
        if (!rd.Read()) return null;
        return ReadStateRow(rd);
    }

    private static FileIndexStateRow ReadStateRow(SqliteDataReader rd) => new(
        rd.GetString(0), rd.GetString(1), rd.GetString(2), rd.GetString(3), rd.GetString(4), rd.GetInt32(5),
        rd.GetString(6), rd.GetString(7), rd.GetInt64(8), rd.GetInt64(9), rd.GetInt64(10), rd.GetInt64(11), rd.GetInt64(12),
        DateTime.TryParse(rd.IsDBNull(13) ? null : rd.GetString(13), out var dt) ? dt : null,
        rd.IsDBNull(14) ? null : rd.GetString(14), rd.GetInt64(15) != 0, rd.GetInt64(16) != 0);

    public void UpsertState(FileIndexStateRow s)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO index_state(target_key,scope_key,root_path,physical_root,target_kind,target_pid,fingerprint,state,
                active_generation,building_generation,indexed_entries,scanned_entries,excluded_entries,built_at_utc,last_error,
                include_hidden,fts_enabled,updated_at)
            VALUES($t,$s,$r,$pr,$k,$pid,$fp,$st,$ag,$bg,$ie,$se,$ee,$ba,$le,$ih,$fts,$up)
            ON CONFLICT(target_key,scope_key,root_path) DO UPDATE SET physical_root=excluded.physical_root,target_kind=excluded.target_kind,
                target_pid=excluded.target_pid,fingerprint=excluded.fingerprint,state=excluded.state,active_generation=excluded.active_generation,
                building_generation=excluded.building_generation,indexed_entries=excluded.indexed_entries,scanned_entries=excluded.scanned_entries,
                excluded_entries=excluded.excluded_entries,built_at_utc=excluded.built_at_utc,last_error=excluded.last_error,
                include_hidden=excluded.include_hidden,fts_enabled=excluded.fts_enabled,updated_at=excluded.updated_at
            """;
        AddStateParams(cmd, s);
        cmd.ExecuteNonQuery();
    }

    private static void AddStateParams(SqliteCommand cmd, FileIndexStateRow s)
    {
        cmd.Parameters.AddWithValue("$t", s.TargetKey); cmd.Parameters.AddWithValue("$s", s.ScopeKey); cmd.Parameters.AddWithValue("$r", s.RootPath);
        cmd.Parameters.AddWithValue("$pr", s.PhysicalRoot); cmd.Parameters.AddWithValue("$k", s.TargetKind); cmd.Parameters.AddWithValue("$pid", s.TargetPid);
        cmd.Parameters.AddWithValue("$fp", s.Fingerprint); cmd.Parameters.AddWithValue("$st", s.State); cmd.Parameters.AddWithValue("$ag", s.ActiveGeneration);
        cmd.Parameters.AddWithValue("$bg", s.BuildingGeneration); cmd.Parameters.AddWithValue("$ie", s.IndexedEntries); cmd.Parameters.AddWithValue("$se", s.ScannedEntries);
        cmd.Parameters.AddWithValue("$ee", s.ExcludedEntries); cmd.Parameters.AddWithValue("$ba", s.BuiltAtUtc?.ToString("O") ?? (object)DBNull.Value);
        cmd.Parameters.AddWithValue("$le", s.LastError ?? (object)DBNull.Value); cmd.Parameters.AddWithValue("$ih", s.IncludeHidden ? 1 : 0);
        cmd.Parameters.AddWithValue("$fts", s.FtsEnabled ? 1 : 0); cmd.Parameters.AddWithValue("$up", DateTime.UtcNow.ToString("O"));
    }

    public void MarkChanged(string target, string path)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            UPDATE index_state SET state='stale',last_error='目录有变更',
                dirty_dir=CASE WHEN state='ready' OR dirty_dir=$d THEN $d ELSE NULL END
            WHERE target_key=$t AND state IN ('ready','building','stale') AND
              (root_path='/' OR root_path=$p OR instr($p,root_path||'/')=1 OR instr(root_path,$p||'/')=1)
            """;
        cmd.Parameters.AddWithValue("$t", target);
        cmd.Parameters.AddWithValue("$p", path);
        cmd.Parameters.AddWithValue("$d", FileBrowserPath.Parent(path) ?? "/");
        cmd.ExecuteNonQuery();
    }

    // 只复用已索引的子目录。多个写入目录、FTS 或未建过的目录统一回退完整扫描。
    public string? DirtyDirectory(FileIndexStateRow state)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT dirty_dir FROM index_state i WHERE target_key=$t AND scope_key=$s AND root_path=$r
            AND dirty_dir<>root_path AND state='stale' AND EXISTS (
                SELECT 1 FROM search_dir d WHERE d.target_key=i.target_key AND d.scope_key=i.scope_key
                AND d.root_path=i.root_path AND d.generation=i.active_generation AND d.dir=i.dirty_dir)
            """;
        cmd.Parameters.AddWithValue("$t",state.TargetKey);
        cmd.Parameters.AddWithValue("$s",state.ScopeKey);
        cmd.Parameters.AddWithValue("$r",state.RootPath);
        return cmd.ExecuteScalar() as string;
    }

    public long CarryForward(FileIndexStateRow state, string dirty, long generation)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            UPDATE search_dir SET generation=$new WHERE target_key=$t AND scope_key=$s AND root_path=$r
              AND generation=$old AND dir<>$d AND instr(dir,$d||'/')<>1;
            SELECT count(*) FROM search_dir JOIN path_entry ON dir_id=search_dir.id
              WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation=$new;
            """;
        cmd.Parameters.AddWithValue("$t",state.TargetKey);
        cmd.Parameters.AddWithValue("$s",state.ScopeKey);
        cmd.Parameters.AddWithValue("$r",state.RootPath);
        cmd.Parameters.AddWithValue("$d",dirty);
        cmd.Parameters.AddWithValue("$old",state.ActiveGeneration);
        cmd.Parameters.AddWithValue("$new",generation);
        var count = Convert.ToInt64(cmd.ExecuteScalar());
        tx.Commit();
        return count;
    }

    public void DeleteAll(string targetKey, string scopeKey, string root)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var sql in new[] {
            "DELETE FROM path_entry WHERE dir_id IN (SELECT id FROM search_dir WHERE target_key=$t AND scope_key=$s AND root_path=$r)",
            "DELETE FROM search_dir WHERE target_key=$t AND scope_key=$s AND root_path=$r",
            "DELETE FROM index_state WHERE target_key=$t AND scope_key=$s AND root_path=$r" })
        {
            using var cmd = conn.CreateCommand(); cmd.Transaction = tx; cmd.CommandText = sql;
            cmd.Parameters.AddWithValue("$t", targetKey); cmd.Parameters.AddWithValue("$s", scopeKey); cmd.Parameters.AddWithValue("$r", root);
            cmd.ExecuteNonQuery();
        }
        if (_options.EnableFts5 && FtsAvailable)
        {
            using var f = conn.CreateCommand(); f.Transaction = tx;
            f.CommandText = "DELETE FROM path_entry_fts WHERE target_key=$t AND scope_key=$s AND root_path=$r";
            f.Parameters.AddWithValue("$t", targetKey); f.Parameters.AddWithValue("$s", scopeKey); f.Parameters.AddWithValue("$r", root);
            f.ExecuteNonQuery();
        }
        tx.Commit();
    }

    public void InsertBatch(FileIndexStateRow state, IReadOnlyList<CrawledEntry> entries, long generation)
    {
        if (entries.Count == 0) return;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand(); cmd.Transaction = tx;
        using var directory = conn.CreateCommand();
        directory.Transaction = tx;
        directory.CommandText = """
            INSERT INTO search_dir(target_key,scope_key,root_path,generation,dir,dir_lower)
            VALUES($t,$s,$r,$g,$d,$dl) ON CONFLICT DO UPDATE SET dir_lower=excluded.dir_lower RETURNING id
            """;
        directory.Parameters.AddWithValue("$t",state.TargetKey);
        directory.Parameters.AddWithValue("$s",state.ScopeKey);
        directory.Parameters.AddWithValue("$r",state.RootPath);
        directory.Parameters.AddWithValue("$g",generation);
        var dir = directory.Parameters.Add("$d",SqliteType.Text);
        var lower = directory.Parameters.Add("$dl",SqliteType.Text);
        string? previous = null;
        cmd.CommandText = "INSERT OR REPLACE INTO path_entry VALUES($d,$nl,$n,$id,$sz,$mt,$it)";
        var pD = cmd.Parameters.Add("$d", SqliteType.Integer);
        var pNL = cmd.Parameters.Add("$nl",SqliteType.Text);
        var pN = cmd.Parameters.Add("$n",SqliteType.Text);
        var pI = cmd.Parameters.Add("$id", SqliteType.Integer);
        var pZ = cmd.Parameters.Add("$sz", SqliteType.Integer);
        var pM = cmd.Parameters.Add("$mt", SqliteType.Integer);
        var pIt = cmd.Parameters.Add("$it", SqliteType.Integer);
        var fts = _options.EnableFts5 && state.FtsEnabled && FtsAvailable;
        SqliteCommand? fcmd = null; SqliteParameter? fT = null, fS = null, fR = null, fNL = null, fPL = null, fP = null, fG = null;
        if (fts)
        {
            fcmd = conn.CreateCommand(); fcmd.Transaction = tx;
            fcmd.CommandText = "INSERT INTO path_entry_fts(target_key,scope_key,root_path,name_lower,path_lower,path,generation) VALUES($t,$s,$r,$nl,$pl,$p,$g)";
            fT = fcmd.Parameters.Add("$t", SqliteType.Text); fS = fcmd.Parameters.Add("$s", SqliteType.Text); fR = fcmd.Parameters.Add("$r", SqliteType.Text);
            fNL = fcmd.Parameters.Add("$nl", SqliteType.Text); fPL = fcmd.Parameters.Add("$pl", SqliteType.Text); fP = fcmd.Parameters.Add("$p", SqliteType.Text);
            fG = fcmd.Parameters.Add("$g", SqliteType.Integer);
        }
        foreach (var e in entries)
        {
            if (e.IsSymlink) continue;
            if (e.Dir != previous)
            {
                previous = e.Dir;
                dir.Value = e.Dir;
                lower.Value = e.Dir.ToLowerInvariant();
                pD.Value = directory.ExecuteScalar()!;
            }
            pNL.Value = e.Name.ToLowerInvariant(); pN.Value = e.Name == (string)pNL.Value ? "" : e.Name;
            pI.Value = e.IsDirectory ? 1 : 0; pZ.Value = e.Size; pM.Value = e.ModifiedUtc.Ticks;
            pIt.Value = e.IsTextual ? 1 : 0;
            cmd.ExecuteNonQuery();
            if (fcmd is not null)
            {
                fT!.Value = state.TargetKey; fS!.Value = state.ScopeKey; fR!.Value = state.RootPath;
                fNL!.Value = pNL.Value; fPL!.Value = e.Path.ToLowerInvariant(); fP!.Value = e.Path; fG!.Value = generation;
                fcmd.ExecuteNonQuery();
            }
        }
        fcmd?.Dispose();
        tx.Commit();
    }

    public void DeleteGenerationsExcept(string targetKey, string scopeKey, string root, long keepGeneration)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = "DELETE FROM path_entry WHERE dir_id IN (SELECT id FROM search_dir WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation<>$g); DELETE FROM search_dir WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation<>$g";
            cmd.Parameters.AddWithValue("$t", targetKey); cmd.Parameters.AddWithValue("$s", scopeKey);
            cmd.Parameters.AddWithValue("$r", root); cmd.Parameters.AddWithValue("$g", keepGeneration);
            cmd.ExecuteNonQuery();
        }
        if (_options.EnableFts5 && FtsAvailable)
        {
            using var f = conn.CreateCommand(); f.Transaction = tx;
            f.CommandText = "DELETE FROM path_entry_fts WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation<>$g";
            f.Parameters.AddWithValue("$t", targetKey); f.Parameters.AddWithValue("$s", scopeKey);
            f.Parameters.AddWithValue("$r", root); f.Parameters.AddWithValue("$g", keepGeneration);
            f.ExecuteNonQuery();
        }
        tx.Commit();
    }

    private static string EscapeLike(string value) => value.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");

    public async Task<(List<FileIndexQueryRow> Rows, int Total, bool Truncated)> QueryAsync(FileIndexSearchSpec spec, CancellationToken ct)
    {
        await _querySlots.WaitAsync(ct);
        try
        {
            using var conn = Open();
            var where = new StringBuilder("target_key=$t AND scope_key=$s AND root_path=$r AND generation=$g");
            using var cmd = conn.CreateCommand();
            cmd.Parameters.AddWithValue("$t", spec.TargetKey); cmd.Parameters.AddWithValue("$s", spec.ScopeKey);
            cmd.Parameters.AddWithValue("$r", spec.RootPath); cmd.Parameters.AddWithValue("$g", spec.Generation);
            if (!string.IsNullOrWhiteSpace(spec.SubtreeRoot) && spec.SubtreeRoot != spec.RootPath && spec.SubtreeRoot != "/")
            {
                where.Append(" AND (dir=$sub OR instr(dir,$subPfx)=1)");
                cmd.Parameters.AddWithValue("$sub", spec.SubtreeRoot);
                cmd.Parameters.AddWithValue("$subPfx", spec.SubtreeRoot.TrimEnd('/') + "/");
            }

            var source = "path_entry CROSS JOIN search_dir ON dir_id=search_dir.id";
            const string path = "(rtrim(dir,'/') || '/' || name)";
            const string folded = "(rtrim(dir_lower,'/') || '/' || name_lower)";
            var col = spec.CaseSensitive ? (spec.QueryIsPath ? path : "name") : (spec.QueryIsPath ? folded : "name_lower");
            var q = spec.CaseSensitive ? spec.Query : spec.Query.ToLowerInvariant();
            string order = " CASE WHEN " + col + " = $q THEN 0 WHEN " + col + " LIKE $qpfx ESCAPE '\\' THEN 1 ELSE 2 END, is_dir DESC, " + col + ", dir_id, name";
            cmd.Parameters.AddWithValue("$q", q);
            cmd.Parameters.AddWithValue("$qpfx", EscapeLike(q) + "%");
            if (spec.MatchMode == "exact")
                where.Append($" AND {col} = $q");
            else if (spec.MatchMode == "prefix")
                where.Append($" AND {col} LIKE $qpfx ESCAPE '\\'");
            else
                where.Append($" AND instr({col},$q)>0");

            if (spec.UseFts && spec.MatchMode == "contains" && q.EnumerateRunes().Count() >= 3)
            {
                where.Append(" AND name_lower IN (SELECT name_lower FROM path_entry_fts WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation=$g AND path_entry_fts MATCH $fts)");
                var field = spec.QueryIsPath ? "path_lower" : "name_lower";
                cmd.Parameters.AddWithValue("$fts", field + " : \"" + q.ToLowerInvariant().Replace("\"", "\"\"") + "\"");
            }
            if (!spec.IncludeHidden) where.Append(" AND name_lower NOT LIKE '.%' ESCAPE '\\' AND dir NOT LIKE '%/.%' ESCAPE '\\'");

            ct.ThrowIfCancellationRequested();
            using var registration = ct.Register(() => SQLitePCL.raw.sqlite3_interrupt(conn.Handle));
            cmd.CommandText = $"SELECT name,{path},dir,is_dir,size,mtime_utc,is_textual FROM {source} WHERE {where} ORDER BY {order} LIMIT $limit OFFSET $offset";
            cmd.Parameters.AddWithValue("$limit", spec.Limit + 1);
            cmd.Parameters.AddWithValue("$offset", spec.Offset);
            var rows = new List<FileIndexQueryRow>();
            using var rd = cmd.ExecuteReader();
            while (rd.Read())
            {
                rows.Add(new FileIndexQueryRow(rd.GetString(0), rd.GetString(1), rd.GetString(2), rd.GetInt64(3) != 0,
                    rd.GetInt64(4), new DateTime(rd.GetInt64(5), DateTimeKind.Utc), false,
                    rd.GetInt64(3) != 0 ? "" : Path.GetExtension(rd.GetString(0)), rd.GetInt64(6) != 0));
            }
            var truncated = rows.Count > spec.Limit;
            var total = spec.Offset + rows.Count;
            if (truncated) rows.RemoveAt(rows.Count - 1);
            return (rows, total, truncated);
        }
        catch (SqliteException) when (ct.IsCancellationRequested) { throw new OperationCanceledException(ct); }
        finally { _querySlots.Release(); }
    }

    public void Dispose() => _querySlots.Dispose();
}
