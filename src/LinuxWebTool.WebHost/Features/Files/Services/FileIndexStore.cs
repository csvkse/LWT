using System.Text;
using Microsoft.Data.Sqlite;

namespace LinuxWebTool.WebHost.Features.Files.Services;

internal sealed record FileIndexStateRow(
    string TargetKey, string ScopeKey, string RootPath, string PhysicalRoot, string TargetKind, int TargetPid,
    string Fingerprint, string State, long ActiveGeneration, long BuildingGeneration, long IndexedEntries,
    long ScannedEntries, long ExcludedEntries, DateTime? BuiltAtUtc, string? LastError, bool IncludeHidden, bool FtsEnabled);

internal sealed record FileIndexQueryRow(string Name, string Path, string Dir, bool IsDirectory, long Size, DateTime ModifiedUtc, bool IsSymlink, string Extension, bool IsTextual);

internal sealed record CrawledEntry(string Name, string Dir, string Path, bool IsDirectory, long Size, DateTime ModifiedUtc, bool IsSymlink, string Extension, bool IsTextual);

internal sealed record FileIndexSearchSpec(
    string TargetKey, string ScopeKey, string RootPath, long Generation, string Query, bool QueryIsPath,
    bool CaseSensitive, string MatchMode, bool IncludeHidden, int Limit, int Offset, bool UseFts);

/// <summary>
/// 独立 SQLite 文件名索引库：默认 WITHOUT ROWID B-tree（(name_lower, dir) 前缀/精确/包含），
/// 可选 FTS5 trigram 表并在启动时自检；短查询(<3)自动回退 B-tree LIKE。
/// 单写者由协调器串行，查询连接最多 2 条，每连接页缓存约 2 MiB。
/// </summary>
public sealed class FileIndexStore : IDisposable
{
    private const int SchemaVersion = 1;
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
        pragma.CommandText = $"PRAGMA busy_timeout=5000;PRAGMA cache_size=-{Math.Max(512, _options.SqliteCacheKiB)};PRAGMA temp_store=MEMORY;";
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
            drop.CommandText = "DROP TABLE IF EXISTS path_entry;DROP TABLE IF EXISTS index_state;DROP TABLE IF EXISTS path_entry_fts;DROP TABLE IF EXISTS meta;";
            drop.ExecuteNonQuery();
        }
        using (var ddl = conn.CreateCommand())
        {
            ddl.CommandText = """
                CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS path_entry(
                    target_key TEXT NOT NULL, scope_key TEXT NOT NULL, root_path TEXT NOT NULL,
                    name_lower TEXT NOT NULL, dir TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL,
                    path_lower TEXT NOT NULL, is_dir INTEGER NOT NULL, size INTEGER NOT NULL,
                    mtime_utc TEXT NOT NULL, is_symlink INTEGER NOT NULL, extension TEXT NOT NULL,
                    is_textual INTEGER NOT NULL, generation INTEGER NOT NULL,
                    PRIMARY KEY(target_key, scope_key, root_path, name_lower, dir, name, generation)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS idx_path_entry_path ON path_entry(target_key, scope_key, root_path, generation, path);
                CREATE TABLE IF NOT EXISTS index_state(
                    target_key TEXT NOT NULL, scope_key TEXT NOT NULL, root_path TEXT NOT NULL,
                    physical_root TEXT NOT NULL DEFAULT '', target_kind TEXT NOT NULL DEFAULT 'container',
                    target_pid INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'idle', active_generation INTEGER NOT NULL DEFAULT 0,
                    building_generation INTEGER NOT NULL DEFAULT 0, indexed_entries INTEGER NOT NULL DEFAULT 0,
                    scanned_entries INTEGER NOT NULL DEFAULT 0, excluded_entries INTEGER NOT NULL DEFAULT 0,
                    built_at_utc TEXT, last_error TEXT, include_hidden INTEGER NOT NULL DEFAULT 1,
                    fts_enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
                    PRIMARY KEY(target_key, scope_key, root_path)
                ) WITHOUT ROWID;
                INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', '1');
                """;
            ddl.ExecuteNonQuery();
        }
        try { File.SetUnixFileMode(_dbPath, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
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
        return new FileIndexStateRow(rd.GetString(0), rd.GetString(1), rd.GetString(2), rd.GetString(3), rd.GetString(4), rd.GetInt32(5),
            rd.GetString(6), rd.GetString(7), rd.GetInt64(8), rd.GetInt64(9), rd.GetInt64(10), rd.GetInt64(11), rd.GetInt64(12),
            DateTime.TryParse(rd.IsDBNull(13) ? null : rd.GetString(13), out var dt) ? dt : null,
            rd.IsDBNull(14) ? null : rd.GetString(14), rd.GetInt64(15) != 0, rd.GetInt64(16) != 0);
    }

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

    public void DeleteAll(string targetKey, string scopeKey, string root)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var sql in new[] {
            "DELETE FROM path_entry WHERE target_key=$t AND scope_key=$s AND root_path=$r",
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
        cmd.CommandText = """
            INSERT OR REPLACE INTO path_entry(target_key,scope_key,root_path,name_lower,dir,name,path,path_lower,
                is_dir,size,mtime_utc,is_symlink,extension,is_textual,generation)
            VALUES($t,$s,$r,$nl,$d,$n,$p,$pl,$id,$sz,$mt,$sl,$ex,$it,$g)
            """;
        var pT = cmd.Parameters.Add("$t", SqliteType.Text); var pS = cmd.Parameters.Add("$s", SqliteType.Text);
        var pR = cmd.Parameters.Add("$r", SqliteType.Text); var pNL = cmd.Parameters.Add("$nl", SqliteType.Text);
        var pD = cmd.Parameters.Add("$d", SqliteType.Text); var pN = cmd.Parameters.Add("$n", SqliteType.Text);
        var pP = cmd.Parameters.Add("$p", SqliteType.Text); var pPL = cmd.Parameters.Add("$pl", SqliteType.Text);
        var pI = cmd.Parameters.Add("$id", SqliteType.Integer); var pZ = cmd.Parameters.Add("$sz", SqliteType.Integer);
        var pM = cmd.Parameters.Add("$mt", SqliteType.Text); var pSL = cmd.Parameters.Add("$sl", SqliteType.Integer);
        var pE = cmd.Parameters.Add("$ex", SqliteType.Text); var pIt = cmd.Parameters.Add("$it", SqliteType.Integer);
        var pG = cmd.Parameters.Add("$g", SqliteType.Integer);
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
        pT.Value = state.TargetKey; pS.Value = state.ScopeKey; pR.Value = state.RootPath; pG.Value = generation;
        foreach (var e in entries)
        {
            pNL.Value = e.Name.ToLowerInvariant(); pD.Value = e.Dir; pN.Value = e.Name; pP.Value = e.Path; pPL.Value = e.Path.ToLowerInvariant();
            pI.Value = e.IsDirectory ? 1 : 0; pZ.Value = e.Size; pM.Value = e.ModifiedUtc.ToString("O"); pSL.Value = e.IsSymlink ? 1 : 0;
            pE.Value = e.Extension; pIt.Value = e.IsTextual ? 1 : 0;
            cmd.ExecuteNonQuery();
            if (fcmd is not null)
            {
                fT!.Value = state.TargetKey; fS!.Value = state.ScopeKey; fR!.Value = state.RootPath;
                fNL!.Value = pNL.Value; fPL!.Value = pPL.Value; fP!.Value = e.Path; fG!.Value = generation;
                fcmd.ExecuteNonQuery();
            }
        }
        tx.Commit();
    }

    public void DeleteGenerationsExcept(string targetKey, string scopeKey, string root, long keepGeneration)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = "DELETE FROM path_entry WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation<>$g";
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

    public void DeletePaths(string targetKey, string scopeKey, string root, long generation, IReadOnlyList<string> paths, bool recursive)
    {
        if (paths.Count == 0) return;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var path in paths)
        {
            using var cmd = conn.CreateCommand(); cmd.Transaction = tx;
            cmd.CommandText = recursive
                ? "DELETE FROM path_entry WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation=$g AND (path=$p OR path LIKE $pfx ESCAPE '\\')"
                : "DELETE FROM path_entry WHERE target_key=$t AND scope_key=$s AND root_path=$r AND generation=$g AND path=$p";
            cmd.Parameters.AddWithValue("$t", targetKey); cmd.Parameters.AddWithValue("$s", scopeKey);
            cmd.Parameters.AddWithValue("$r", root); cmd.Parameters.AddWithValue("$g", generation);
            cmd.Parameters.AddWithValue("$p", path);
            if (recursive) cmd.Parameters.AddWithValue("$pfx", EscapeLike(path) + "/%");
            cmd.ExecuteNonQuery();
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

            var col = spec.CaseSensitive ? (spec.QueryIsPath ? "path" : "name") : (spec.QueryIsPath ? "path_lower" : "name_lower");
            var q = spec.CaseSensitive ? spec.Query : spec.Query.ToLowerInvariant();
            if (!spec.IncludeHidden) where.Append(" AND name NOT LIKE '.%' ESCAPE '\\' AND path NOT LIKE '%/.%' ESCAPE '\\'");

            string order = " CASE WHEN " + col + " = $q THEN 0 WHEN " + col + " LIKE $qpfx ESCAPE '\\' THEN 1 ELSE 2 END, is_dir DESC, " + col + ", path";
            if (spec.MatchMode == "exact")
            {
                where.Append(" AND ").Append(col).Append(" = $q"); cmd.Parameters.AddWithValue("$q", q);
                cmd.Parameters.AddWithValue("$qpfx", q + "%");
            }
            else if (spec.MatchMode == "prefix")
            {
                where.Append(" AND ").Append(col).Append(" LIKE $qpfx ESCAPE '\\'");
                cmd.Parameters.AddWithValue("$q", q); cmd.Parameters.AddWithValue("$qpfx", EscapeLike(q) + "%");
            }
            else if (spec.UseFts && q.Length >= 3)
            {
                var ftsTerm = "\"" + q.Replace("\"", "\"\"") + "\"";
                where.Append(" AND EXISTS (SELECT 1 FROM path_entry_fts f WHERE f.target_key=path_entry.target_key AND f.scope_key=path_entry.scope_key AND f.root_path=path_entry.root_path AND f.path=path_entry.path AND f.generation=path_entry.generation AND path_entry_fts MATCH $fts)");
                cmd.Parameters.AddWithValue("$fts", ftsTerm);
                cmd.Parameters.AddWithValue("$q", q); cmd.Parameters.AddWithValue("$qpfx", EscapeLike(q) + "%");
            }
            else
            {
                where.Append(" AND ").Append(col).Append(" LIKE $qlike ESCAPE '\\'");
                cmd.Parameters.AddWithValue("$q", q); cmd.Parameters.AddWithValue("$qpfx", EscapeLike(q) + "%");
                cmd.Parameters.AddWithValue("$qlike", "%" + EscapeLike(q) + "%");
            }

            using var countCmd = conn.CreateCommand();
            countCmd.CommandText = $"SELECT COUNT(*) FROM (SELECT 1 FROM path_entry WHERE {where} LIMIT 10001)";
            foreach (SqliteParameter p in cmd.Parameters) countCmd.Parameters.AddWithValue(p.ParameterName, p.Value);
            var total = Convert.ToInt32(countCmd.ExecuteScalar() ?? 0);

            cmd.CommandText = $"SELECT name,path,dir,is_dir,size,mtime_utc,is_symlink,extension,is_textual FROM path_entry WHERE {where} ORDER BY {order} LIMIT $limit OFFSET $offset";
            cmd.Parameters.AddWithValue("$limit", spec.Limit + 1);
            cmd.Parameters.AddWithValue("$offset", spec.Offset);
            var rows = new List<FileIndexQueryRow>();
            using var rd = cmd.ExecuteReader();
            while (rd.Read())
            {
                rows.Add(new FileIndexQueryRow(rd.GetString(0), rd.GetString(1), rd.GetString(2), rd.GetInt64(3) != 0,
                    rd.GetInt64(4), DateTime.TryParse(rd.GetString(5), out var dt) ? dt : DateTime.MinValue,
                    rd.GetInt64(6) != 0, rd.GetString(7), rd.GetInt64(8) != 0));
            }
            var truncated = rows.Count > spec.Limit || total > 10000;
            if (rows.Count > spec.Limit) rows.RemoveAt(rows.Count - 1);
            return (rows, Math.Min(total, 10000), truncated);
        }
        finally { _querySlots.Release(); }
    }

    public void Dispose() => _querySlots.Dispose();
}
