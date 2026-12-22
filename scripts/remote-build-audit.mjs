#!/usr/bin/env node
/**
 * 本地/入口层远端构建审计模块（零依赖 Node ESM）。
 *
 * 职责：
 *  - 生成 runId 并将结构化审计写入 artifacts/remote-build-audits/<runId>/audit.json
 *    （tmp + rename 原子写，文件权限 0600）；
 *  - 严格脱敏（API Key / Token / Secret / Password / Pass / Auth / Cookie / 私钥 / Bearer / Basic）；
 *  - 失败降级：任何目录创建、写入、清理异常仅输出 stderr 告警，绝不抛出或改变调用方退出码；
 *  - 支持 LWT_REMOTE_AUDIT=0 或 --no-audit 禁用；
 *  - 保留策略：默认保留最近 50 份或 30 天，清理失败忽略。
 *
 * 设计约束：禁止将 env/* 原文或真实凭据写入审计。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const AUDIT_SCHEMA_VERSION = 1;
export const DEFAULT_AUDIT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'artifacts',
  'remote-build-audits',
);
export const DEFAULT_MAX_RUNS = 50;
export const DEFAULT_MAX_AGE_DAYS = 30;
export const DEFAULT_LOG_TAIL_BYTES = 4096;
const RAW_LOG_BUFFER_LIMIT = 64 * 1024;

const SENSITIVE_TOKENS = new Set([
  'key',
  'apikey',
  'token',
  'secret',
  'password',
  'passwd',
  'pass',
  'pwd',
  'auth',
  'authorization',
  'cookie',
  'cookies',
  'private',
  'credential',
  'credentials',
]);

export function isSensitiveKey(key) {
  const raw = String(key || '').trim();
  if (!raw) return false;
  if (/private\s+key/i.test(raw)) return true;
  const parts = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p.toLowerCase());
  return parts.some((p) => SENSITIVE_TOKENS.has(p) || SENSITIVE_TOKENS.has(p.replace(/\d+$/, '')));
}

/**
 * 对任意文本做脱敏，所有敏感值统一掩码为 <REDACTED>。
 * @param {unknown} input
 * @returns {string}
 */
export function redactSensitiveText(input) {
  let text = input === null || input === undefined ? '' : String(input);
  if (!text) return text;

  // 1) 多行/单行 PEM 私钥
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, // security-gate:ignore SEC-PRIVATE-KEY reason=redaction-detector-regex
    '<REDACTED>',
  );

  // 2) Authorization 风格的 Bearer / Basic 凭据
  text = text.replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{4,}/gi, '$1<REDACTED>');

  // 3) 常见前缀 Token（OpenAI 风格 sk-*、lwt_* 等）
  text = text.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '<REDACTED>');
  text = text.replace(/\blwt_[A-Za-z0-9_-]{8,}\b/g, '<REDACTED>');

  // 4) KEY=VALUE / "key": "value" / key: value 形式的敏感键值
  text = text.replace(
    /(^|[\s"'({,;\[?&])([A-Za-z0-9_.-]{1,120})(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}\]]+)/g,
    (match, pre, key, sep, value) => {
      if (!isSensitiveKey(key)) return match;
      const masked = value.startsWith('"') ? '"<REDACTED>"' : value.startsWith("'") ? "'<REDACTED>'" : '<REDACTED>';
      return `${pre}${key}${sep}${masked}`;
    },
  );

  // 5) CLI 形式 --api-key value / --password value
  text = text.replace(
    /(--[A-Za-z0-9_-]{1,80})\s+([^\s'"][^\s]*)/g,
    (match, flag, value) => {
      if (!isSensitiveKey(flag.replace(/^--/, ''))) return match;
      return `${flag} <REDACTED>`;
    },
  );

  return text;
}

/**
 * 递归脱敏对象（用于写盘前的最终防线）。不修改原对象。
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth]
 * @returns {unknown}
 */
export function redactObject(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth > 12) return '<TRUNCATED>';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '<CIRCULAR>';
    seen.add(value);
    const out = value.map((item) => redactObject(item, seen, depth + 1));
    seen.delete(value);
    return out;
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (seen.has(value)) return '<CIRCULAR>';
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (isSensitiveKey(k)) {
        out[k] = '<REDACTED>';
      } else {
        out[k] = redactObject(v, seen, depth + 1);
      }
    }
    seen.delete(value);
    return out;
  }
  return redactSensitiveText(String(value));
}

export function generateRunId(now = new Date(), randomHex = null) {
  const d = now instanceof Date ? now : new Date(now);
  const iso = Number.isNaN(d.getTime()) ? new Date() : d;
  const ts = iso.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const rand = typeof randomHex === 'string' && randomHex
    ? randomHex.slice(0, 8)
    : crypto.randomBytes(3).toString('hex');
  return `${ts}-${process.pid}-${rand}`;
}

export function collectGitInfo(repoRoot) {
  try {
    const opts = { cwd: repoRoot, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] };
    const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], opts);
    if (commit.status !== 0) return { commit: null, branch: null, dirty: null };
    const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts);
    const status = spawnSync('git', ['status', '--porcelain'], opts);
    return {
      commit: String(commit.stdout || '').trim() || null,
      branch: branch.status === 0 ? String(branch.stdout || '').trim() || null : null,
      dirty: status.status === 0 ? String(status.stdout || '').trim().length > 0 : null,
    };
  } catch {
    return { commit: null, branch: null, dirty: null };
  }
}

function resolveArtifactPath(artifact, baseDir) {
  if (!artifact) return '';
  if (typeof artifact === 'string') return path.resolve(baseDir, artifact);
  const raw = artifact.absPath || artifact.path || artifact.localPath || artifact.relPath || artifact.name || '';
  if (!raw) return '';
  return path.isAbsolute(raw) ? raw : path.resolve(baseDir, raw);
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 校验本地产物 SHA256。
 * 兼容 `verifyArtifactSha256(artifactsArray, { baseDir })` 与 `verifyArtifactSha256(singleOrArray, { expectedSha256 })`。
 * 返回：数组输入返回数组；单个对象输入返回单个对象；不抛出异常。
 */
export function verifyArtifactSha256(artifacts, options = {}) {
  const single = !Array.isArray(artifacts) && artifacts && typeof artifacts === 'object';
  const list = Array.isArray(artifacts) ? artifacts : (artifacts ? [artifacts] : []);
  const baseDir = options.baseDir || process.cwd();
  const expectedOverride = options.expectedSha256 ?? options.sha256 ?? null;

  const results = list.map((item) => {
    const isStr = typeof item === 'string';
    const raw = isStr ? { path: item } : { ...item };
    const expectedRaw = expectedOverride || raw.sha256 || raw.expectedSha256 || '';
    const expected = String(expectedRaw || '').replace(/^sha256:/i, '').trim().toLowerCase();
    const absPath = resolveArtifactPath(raw, baseDir);
    const entry = {
      ...raw,
      absPath: absPath || undefined,
      sha256: expected || raw.sha256 || null,
      exists: false,
      verified: false,
      verifyMode: 'local_rehash',
    };
    if (!absPath) {
      entry.error = 'missing_path';
      return entry;
    }
    try {
      const stat = fs.statSync(absPath);
      entry.exists = stat.isFile();
      entry.size = stat.isFile() ? stat.size : entry.size;
      if (!stat.isFile()) {
        entry.error = 'not_a_file';
        return entry;
      }
      const actual = sha256File(absPath);
      entry.actualSha256 = actual;
      if (!expected) {
        entry.error = 'missing_expected_sha256';
        return entry;
      }
      entry.verified = actual === expected;
      if (!entry.verified) entry.error = 'sha256_mismatch';
      return entry;
    } catch (err) {
      entry.exists = false;
      entry.error = err && err.code ? err.code : 'stat_failed';
      return entry;
    }
  });

  return single ? results[0] : results;
}

/**
 * 清理历史审计目录（默认保留最近 maxRuns 份或 maxAgeDays 天）。失败忽略，不抛出。
 */
export function pruneAuditRuns(rootDir = DEFAULT_AUDIT_ROOT, options = {}) {
  const maxRuns = Number.isFinite(Number(options.maxRuns)) ? Math.max(0, Number(options.maxRuns)) : DEFAULT_MAX_RUNS;
  const maxAgeDays = Number.isFinite(Number(options.maxAgeDays)) ? Math.max(0, Number(options.maxAgeDays)) : DEFAULT_MAX_AGE_DAYS;
  const nowMs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const fsImpl = options.fsImpl || fs;
  const result = { removed: [], kept: 0, errors: [] };
  try {
    if (!rootDir || !fsImpl.existsSync(rootDir)) return result;
    const entries = fsImpl.readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => e && e.isDirectory())
      .map((e) => {
        const full = path.join(rootDir, e.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fsImpl.statSync(full).mtimeMs || 0;
        } catch {
          mtimeMs = 0;
        }
        return { name: e.name, full, mtimeMs };
      })
      .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

    const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
    entries.forEach((entry, idx) => {
      const tooMany = maxRuns >= 0 && idx >= maxRuns;
      const tooOld = maxAgeMs > 0 && nowMs - entry.mtimeMs > maxAgeMs;
      if (!tooMany && !tooOld) {
        result.kept += 1;
        return;
      }
      try {
        fsImpl.rmSync(entry.full, { recursive: true, force: true });
        result.removed.push(entry.name);
      } catch (err) {
        result.errors.push({ name: entry.name, error: err && err.message ? err.message : String(err) });
      }
    });
  } catch (err) {
    result.errors.push({ name: '*', error: err && err.message ? err.message : String(err) });
  }
  return result;
}

function defaultWarn(message) {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    /* ignore */
  }
}

function safeUnlink(fsImpl, filePath) {
  try {
    fsImpl.unlinkSync(filePath);
  } catch {
    /* ignore */
  }
}

/**
 * 创建一个审计会话。所有方法均保证不抛出异常。
 * @param {object} options
 */
export function createAuditSession(options = {}) {
  const env = options.env || process.env;
  const argv = Array.isArray(options.argv) ? options.argv.slice() : [];
  const rootDir = options.rootDir
    || env.LWT_REMOTE_AUDIT_DIR
    || DEFAULT_AUDIT_ROOT;
  const fsImpl = options.fsImpl || fs;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const warn = typeof options.writeLog === 'function' ? options.writeLog : defaultWarn;
  const logTailLimit = Number(options.logTailLimit) > 0 ? Number(options.logTailLimit) : DEFAULT_LOG_TAIL_BYTES;
  const disabled = Boolean(options.noAudit)
    || argv.includes('--no-audit')
    || String(env.LWT_REMOTE_AUDIT || '').trim() === '0';

  const startedAtMs = now();
  const runId = options.runId || generateRunId(new Date(startedAtMs));
  const state = {
    kind: options.kind || 'build',
    script: options.script || '',
    version: options.version || null,
    argv,
    cwd: options.cwd || process.cwd(),
    git: options.gitInfo || null,
    warnings: [],
    errors: [],
    phases: [],
    phaseTimingsMs: {},
    nodeSelection: null,
    node: null,
    job: null,
    artifacts: null,
    result: null,
    logChunks: [],
    logBytes: 0,
    logTruncated: false,
    degradedReasons: [],
    finalized: false,
    lastResult: null,
  };

  function addLogText(text) {
    if (text === null || text === undefined) return;
    const str = String(text);
    if (!str) return;
    state.logBytes += Buffer.byteLength(str, 'utf8');
    state.logChunks.push(str);
    let joined = state.logChunks.join('');
    if (Buffer.byteLength(joined, 'utf8') > RAW_LOG_BUFFER_LIMIT) {
      state.logTruncated = true;
      joined = joined.slice(-RAW_LOG_BUFFER_LIMIT);
      state.logChunks = [joined];
    }
  }

  const session = {
    enabled: !disabled,
    disabled,
    runId,
    rootDir,
    get startedAtMs() { return startedAtMs; },

    start() {
      return session;
    },

    recordPhase(name, durationMs, status = 'ok', startedAtMs = null) {
      try {
        if (!name) return session;
        const ms = Math.max(0, Math.round(Number(durationMs) || 0));
        state.phaseTimingsMs[name] = ms;
        state.phases.push({
          name,
          startedAt: startedAtMs != null ? new Date(startedAtMs).toISOString() : new Date(now() - ms).toISOString(),
          durationMs: ms,
          status,
        });
      } catch { /* ignore */ }
      return session;
    },

    setGitInfo(gitInfo) {
      state.git = gitInfo || null;
      return session;
    },

    setNodeSelection(selection = {}) {
      try {
        const attempts = Array.isArray(selection.attempts) ? selection.attempts : [];
        const normalizedAttempts = attempts.map((a) => {
          const n = a && a.node ? a.node : {};
          const probe = a && a.probe ? a.probe : null;
          return {
            id: n.id || (a && a.id) || null,
            priority: n.priority ?? (a && a.priority) ?? null,
            hostId: n.hostId || null,
            ok: Boolean(a && a.ok),
            reason: a && a.reason ? String(a.reason) : '',
            probe: probe ? summarizeProbe(probe) : null,
          };
        });
        const selectedId = selection.selectedNodeId || selection.selectedNode?.id || null;
        const selectedAttempt = normalizedAttempts.find((a) => a.id === selectedId) || null;
        state.nodeSelection = {
          priority: Array.isArray(selection.priority)
            ? selection.priority
            : normalizedAttempts.map((a) => a.id).filter(Boolean),
          attempts: normalizedAttempts,
          selectedNodeId: selectedId,
          probe: selectedAttempt ? selectedAttempt.probe : (selection.probe ? summarizeProbe(selection.probe) : null),
        };
        if (selection.selectedNode || selection.node) {
          const n = selection.selectedNode || selection.node;
          state.node = {
            id: n.id || null,
            priority: n.priority ?? null,
            hostId: n.hostId || null,
            projectId: n.projectId || null,
            mode: n.mode || null,
            baseUrl: selection.baseUrl || null,
            probe: state.nodeSelection.probe,
          };
        }
      } catch { /* ignore */ }
      return session;
    },

    setNode(nodeInfo) {
      state.node = nodeInfo && typeof nodeInfo === 'object' ? { ...nodeInfo } : null;
      return session;
    },

    setResult(result = {}) {
      const exitCode = result.exitCode !== undefined ? result.exitCode : null;
      const ok = result.ok !== undefined
        ? Boolean(result.ok)
        : (exitCode === 0 || exitCode === null);
      const decision = result.decision || null;
      let status = result.status;
      if (!status) {
        if (ok) status = 'success';
        else if (decision === 'block_ask_user') status = 'blocked';
        else status = 'failed';
      }
      state.result = {
        ok,
        decision,
        exitCode,
        lwtRbExitCode: result.lwtRbExitCode !== undefined ? result.lwtRbExitCode : null,
        status,
        errorClass: result.errorClass || (ok ? 'none' : 'unknown'),
        errorSummary: result.errorSummary ? String(result.errorSummary) : '',
      };
      return session;
    },

    setJob(job) {
      state.job = job && typeof job === 'object' ? job : null;
      return session;
    },

    setArtifacts(artifacts) {
      state.artifacts = Array.isArray(artifacts) ? artifacts : null;
      return session;
    },

    verifyArtifacts(artifacts, { baseDir = options.repoRoot || process.cwd() } = {}) {
      try {
        const list = Array.isArray(artifacts) ? artifacts : (artifacts ? [artifacts] : []);
        state.artifacts = verifyArtifactSha256(list, { baseDir });
        return state.artifacts;
      } catch (err) {
        session.addWarning(`产物校验失败: ${err && err.message ? err.message : String(err)}`);
        return [];
      }
    },

    addWarning(message) {
      try {
        const msg = redactSensitiveText(message);
        if (msg) state.warnings.push(msg);
      } catch { /* ignore */ }
      return session;
    },

    addError(message) {
      try {
        const msg = redactSensitiveText(message);
        if (msg) state.errors.push(msg);
      } catch { /* ignore */ }
      return session;
    },

    degrade(reason) {
      try {
        const msg = redactSensitiveText(reason);
        if (msg) state.degradedReasons.push(msg);
      } catch { /* ignore */ }
      return session;
    },

    appendLog(text) {
      try {
        addLogText(text);
      } catch { /* ignore */ }
      return session;
    },

    finalize(overrides = {}) {
      if (state.finalized && state.lastResult) return state.lastResult;
      state.finalized = true;

      if (disabled) {
        const disabledResult = { status: 'disabled', auditPath: null, audit: null, runId, error: null };
        state.lastResult = disabledResult;
        return disabledResult;
      }

      try {
        if (overrides && overrides.result) session.setResult(overrides.result);
        const finishedAtMs = now();
        const totalElapsedMs = Math.max(0, finishedAtMs - startedAtMs);
        const finishedAt = new Date(finishedAtMs).toISOString();
        const startedAt = new Date(startedAtMs).toISOString();
        if (state.phaseTimingsMs.total === undefined) state.phaseTimingsMs.total = totalElapsedMs;

        const rawTail = state.logChunks.join('');
        const redactedTail = redactSensitiveText(rawTail);
        const truncated = state.logTruncated || Buffer.byteLength(redactedTail, 'utf8') > logTailLimit;
        let logTail = redactedTail;
        if (Buffer.byteLength(logTail, 'utf8') > logTailLimit) {
          const buf = Buffer.from(logTail, 'utf8');
          logTail = buf.subarray(buf.length - logTailLimit).toString('utf8');
        }

        const git = state.git || collectGitInfo(options.repoRoot || process.cwd());
        const result = state.result || {
          ok: true,
          decision: null,
          exitCode: null,
          lwtRbExitCode: null,
          status: 'success',
          errorClass: 'none',
          errorSummary: '',
        };

        const warnings = state.warnings.slice();
        if (state.degradedReasons.length > 0) {
          for (const reason of state.degradedReasons) warnings.push(reason);
        }

function redactArgs(argv) {
  const out = [];
  let maskNext = false;
  for (const item of argv) {
    const s = String(item);
    if (maskNext) {
      out.push('<REDACTED>');
      maskNext = false;
      continue;
    }
    const eqIdx = s.indexOf('=');
    if (s.startsWith('-') && eqIdx > 1) {
      const flag = s.slice(0, eqIdx).replace(/^-+/, '').replace(/-/g, '_');
      if (isSensitiveKey(flag)) {
        out.push(`${s.slice(0, eqIdx + 1)}<REDACTED>`);
        continue;
      }
    } else if (s.startsWith('-')) {
      const flag = s.replace(/^-+/, '').replace(/-/g, '_');
      if (isSensitiveKey(flag)) {
        out.push(s);
        maskNext = true;
        continue;
      }
    }
    out.push(redactSensitiveText(s));
  }
  return out;
}

        const safeArgs = redactArgs(state.argv);
        const audit = {
          schemaVersion: AUDIT_SCHEMA_VERSION,
          kind: state.kind,
          runId,
          startedAt,
          finishedAt,
          totalElapsedMs,
          timestamps: {
            startedAt,
            finishedAt,
            totalElapsedMs,
          },
          invocation: {
            script: state.script,
            version: state.version || (git && git.commit) || null,
            args: safeArgs,
            cwd: state.cwd,
            redactionStatus: 'ok',
          },
          entry: {
            script: state.script,
            version: state.version || (git && git.commit) || null,
            args: safeArgs,
            redactionStatus: 'ok',
          },
          git: {
            commit: git?.commit ?? null,
            branch: git?.branch ?? null,
            dirty: git?.dirty ?? null,
          },
          nodeSelection: state.nodeSelection,
          node: state.node,
          phaseTimingsMs: { ...state.phaseTimingsMs },
          phases: state.phases.slice(),
          result,
          job: state.job,
          artifacts: state.artifacts,
          warnings,
          errors: state.errors.slice(),
          logTail,
          logs: {
            summary: logTail,
            truncated,
            originalBytes: state.logBytes,
            tailBytes: Buffer.byteLength(logTail, 'utf8'),
          },
          audit: {
            status: state.degradedReasons.length > 0 ? 'degraded' : 'complete',
            warnings: warnings.slice(),
            writeAttempts: 1,
            redactionStatus: 'ok',
          },
        };

        // 最终安全防线：对象级脱敏
        const safeAudit = redactObject(audit);

        const dir = path.join(rootDir, runId);
        const file = path.join(dir, 'audit.json');
        const tmpFile = path.join(dir, `.audit.json.${process.pid}.${Date.now()}.tmp`);
        const warningsBeforeWrite = warnings.slice();

        try {
          fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
          const payload = `${JSON.stringify(safeAudit, null, 2)}\n`;
          fsImpl.writeFileSync(tmpFile, payload, { mode: 0o600, encoding: 'utf8' });
          try { fsImpl.chmodSync(tmpFile, 0o600); } catch { /* ignore */ }
          fsImpl.renameSync(tmpFile, file);
          try { fsImpl.chmodSync(file, 0o600); } catch { /* ignore */ }
        } catch (err) {
          safeUnlink(fsImpl, tmpFile);
          const msg = `[RemoteAudit] ⚠️ 审计写入失败（已降级，不影响构建结果）: ${err && err.message ? err.message : String(err)}`;
          warn(msg);
          const degraded = redactObject({
            ...safeAudit,
            audit: {
              ...safeAudit.audit,
              status: 'degraded',
              warnings: [...warningsBeforeWrite, `audit_write_failed: ${err && err.message ? err.message : String(err)}`],
              writeAttempts: 2,
            },
          });
          const out = { status: 'degraded', auditPath: null, audit: degraded, runId, error: err && err.message ? err.message : String(err) };
          state.lastResult = out;
          return out;
        }

        // 保留清理：失败忽略
        try {
          pruneAuditRuns(rootDir, {
            maxRuns: options.maxRuns ?? DEFAULT_MAX_RUNS,
            maxAgeDays: options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS,
            fsImpl,
          });
        } catch { /* ignore */ }

        const out = { status: safeAudit.audit.status, auditPath: file, audit: safeAudit, runId, error: null };
        state.lastResult = out;
        return out;
      } catch (err) {
        // 极端兜底：任何未预期异常也不得抛出
        const msg = `[RemoteAudit] ⚠️ 审计降级: ${err && err.message ? err.message : String(err)}`;
        warn(msg);
        const out = { status: 'degraded', auditPath: null, audit: null, runId, error: err && err.message ? err.message : String(err) };
        state.lastResult = out;
        return out;
      }
    },
  };

  return session;
}

export function summarizeProbe(probe) {
  if (!probe || typeof probe !== 'object') return null;
  const tools = probe.tools && typeof probe.tools === 'object' ? { ...probe.tools } : undefined;
  return {
    reachable: probe.reachable === true,
    os: probe.os || null,
    osId: probe.osId || null,
    arch: probe.arch || null,
    libc: probe.libc || null,
    cpuCores: probe.cpuCores ?? null,
    memTotalMB: probe.memTotalMB ?? null,
    diskFreeMBBefore: probe.diskFreeMB ?? probe.diskFreeMBBefore ?? null,
    diskFreeMBAfter: probe.diskFreeMBAfter ?? null,
    dockerDaemonOk: probe.dockerDaemonOk ?? null,
    hostFingerprint: probe.hostFingerprint || null,
    tools: tools || null,
    elapsedMs: probe.elapsedMs ?? null,
  };
}
