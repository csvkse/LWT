'use strict';

/**
 * Shared runtime version discovery, tag resolution, and control-plane routes
 * for LWT plugins (npm registry & GitHub Releases).
 *
 * @module lwt-plugin-runtime/versions
 */

const { spawn } = require('node:child_process');
const serverLib = require('./server');

const API_VERSION = 1;
const DEFAULT_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15 * 1000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

function isExactSemver(spec) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(String(spec || '').trim());
}

function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : []
  };
}

/** Descending Semver comparator: 1.0.0 > 1.0.0-rc.5 > 0.4.0-rc.2 > 0.2.2-rc.5 */
function compareSemverDesc(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return String(b).localeCompare(String(a), undefined, { numeric: true });
  if (!pa) return 1;
  if (!pb) return -1;
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return -1;
  if (pb.pre.length === 0) return 1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return 1;
    if (ib === undefined) return -1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return nb - na;
    } else if (na !== null) {
      return 1;
    } else if (nb !== null) {
      return -1;
    } else if (ia !== ib) {
      return ib.localeCompare(ia);
    }
  }
  return 0;
}

function hasProxyEnv() {
  return Boolean(
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy
  );
}

/**
 * Fetch JSON with optional proxy support (falls back to curl when proxy env is set,
 * because Node.js built-in fetch/undici ignores HTTP_PROXY/HTTPS_PROXY by default).
 */
async function fetchJsonWithProxy(url, opts = {}) {
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const headers = opts.headers || { Accept: 'application/json' };

  if (!hasProxyEnv() && typeof fetch === 'function') {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new Error('response exceeded 10 MiB limit');
    }
    const respHeaders = {};
    res.headers.forEach((v, k) => { respHeaders[k.toLowerCase()] = v; });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.headers = respHeaders;
      throw err;
    }
    return { status: res.status, headers: respHeaders, data: JSON.parse(text) };
  }

  return new Promise((resolve, reject) => {
    const args = ['-sS', '-L', '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))), '-w', '\n%{http_code}'];
    for (const [k, v] of Object.entries(headers)) {
      args.push('-H', `${k}: ${v}`);
    }
    args.push(url);
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    const errChunks = [];
    let totalBytes = 0;
    child.stdout.on('data', (c) => {
      totalBytes += c.length;
      if (totalBytes <= MAX_RESPONSE_BYTES) chunks.push(c);
    });
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (totalBytes > MAX_RESPONSE_BYTES) return reject(new Error('response exceeded 10 MiB limit'));
      if (code !== 0) return reject(new Error(`curl exited ${code}: ${Buffer.concat(errChunks).toString('utf8').trim()}`));
      const raw = Buffer.concat(chunks).toString('utf8');
      const idx = raw.lastIndexOf('\n');
      const status = Number(raw.slice(idx + 1).trim()) || 0;
      const body = raw.slice(0, idx);
      if (status < 200 || status >= 300) {
        const err = new Error(`HTTP ${status}`);
        err.status = status;
        err.headers = {};
        return reject(err);
      }
      try {
        resolve({ status, headers: {}, data: JSON.parse(body) });
      } catch (e) {
        reject(new Error(`invalid JSON response: ${e.message}`));
      }
    });
  });
}

function normalizeRegistryUrl(registry) {
  return String(registry || 'https://registry.npmmirror.com').trim().replace(/\/+$/, '');
}

/**
 * Create an npm registry version source with 60s cache.
 */
function createNpmVersionSource({ packageName, getRegistry, cacheTtlMs = DEFAULT_CACHE_TTL_MS, fetchFn = fetchJsonWithProxy }) {
  let cache = { at: 0, registry: '', data: null };

  async function fetchVersions({ refresh = false } = {}) {
    const registry = normalizeRegistryUrl(typeof getRegistry === 'function' ? getRegistry() : getRegistry);
    const now = Date.now();
    if (!refresh && cache.data && cache.registry === registry && (now - cache.at) < cacheTtlMs) {
      return cache.data;
    }
    const url = `${registry}/${encodeURIComponent(packageName)}`;
    let meta;
    try {
      const res = await fetchFn(url, { headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' } });
      meta = res.data;
    } catch {
      const res = await fetchFn(url, { headers: { Accept: 'application/json' } });
      meta = res.data;
    }
    const distTags = (meta && typeof meta['dist-tags'] === 'object' && meta['dist-tags']) || {};
    const rawVersions = meta && typeof meta.versions === 'object' && meta.versions
      ? Object.keys(meta.versions)
      : [];
    const versions = rawVersions.sort(compareSemverDesc);
    const result = {
      ok: true,
      source: 'npm',
      packageName,
      registry,
      distTags,
      latest: distTags.latest || versions[0] || '',
      versions
    };
    cache = { at: now, registry, data: result };
    return result;
  }

  return { source: 'npm', packageName, fetchVersions };
}

/**
 * Create a GitHub Releases version source with 60s cache and 403/429 rate-limit cooldown.
 */
function createGithubReleaseVersionSource({ repo, getToken, cacheTtlMs = DEFAULT_CACHE_TTL_MS, fetchFn = fetchJsonWithProxy }) {
  let cache = { at: 0, data: null };
  let rateLimitedUntil = 0;

  async function fetchVersions({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && cache.data && (now - cache.at) < cacheTtlMs) {
      return cache.data;
    }
    if (now < rateLimitedUntil) {
      if (cache.data) return { ...cache.data, stale: true, rateLimited: true };
      const err = new Error('GitHub API rate limit cooldown active');
      err.status = 429;
      throw err;
    }
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'LWT-Plugin-Runtime/1.0'
    };
    const token = typeof getToken === 'function' ? getToken() : '';
    if (token) headers.Authorization = `Bearer ${token}`;

    try {
      const url = `https://api.github.com/repos/${repo}/releases?per_page=50`;
      const res = await fetchFn(url, { headers });
      const releases = Array.isArray(res.data) ? res.data : [];
      const versions = releases
        .filter((r) => r && !r.draft && r.tag_name)
        .map((r) => String(r.tag_name).replace(/^v/, ''))
        .sort(compareSemverDesc);
      const latestStable = releases.find((r) => r && !r.draft && !r.prerelease && r.tag_name);
      const latest = latestStable ? String(latestStable.tag_name).replace(/^v/, '') : (versions[0] || '');
      const result = {
        ok: true,
        source: 'github-release',
        repo,
        distTags: latest ? { latest } : {},
        latest,
        versions
      };
      cache = { at: now, data: result };
      return result;
    } catch (err) {
      if (err && (err.status === 403 || err.status === 429)) {
        const retryAfter = Number((err.headers && err.headers['retry-after']) || 0);
        const resetAt = Number((err.headers && err.headers['x-ratelimit-reset']) || 0) * 1000;
        rateLimitedUntil = retryAfter > 0
          ? now + retryAfter * 1000
          : (resetAt > now ? Math.min(resetAt, now + 15 * 60 * 1000) : now + 5 * 60 * 1000);
      }
      throw err;
    }
  }

  return { source: 'github-release', repo, fetchVersions };
}

/**
 * Resolve a requested version spec ('latest', 'auto', dist-tag, or exact semver).
 * Exact semver bypasses remote registry lookup so offline installs still work.
 */
async function resolveRequestedVersion(spec, versionSource) {
  const requested = String(spec || 'latest').trim() || 'latest';
  if (isExactSemver(requested)) {
    return { version: requested, resolvedFromTag: null };
  }
  const tag = requested === 'auto' ? 'latest' : requested;
  const meta = await versionSource.fetchVersions({ refresh: false });
  const resolved = (meta.distTags && meta.distTags[tag]) || (tag === 'latest' ? meta.latest : '');
  if (!resolved) {
    const err = new Error(`unable to resolve tag "${tag}"`);
    err.code = 'TAG_NOT_FOUND';
    throw err;
  }
  return { version: resolved, resolvedFromTag: requested, registry: meta.registry || meta.repo || '' };
}

/**
 * Restart supervisor after a version install or switch if it was running/starting/unhealthy.
 */
function reconcileSupervisorAfterChange(supervisor) {
  if (!supervisor) return false;
  const activeStates = new Set(['running', 'starting', 'unhealthy']);
  if (!activeStates.has(supervisor.state)) return false;
  supervisor.restart().catch(() => { /* surfaced through /status */ });
  return true;
}

/**
 * Create standard control-plane version routes:
 *   GET  /versions
 *   POST /versions/activate
 *   POST /install
 */
function createVersionRoutes({
  runtime,
  supervisor,
  jobs,
  versionSource,
  installFn,
  getDefaultVersion,
  onActivated
}) {
  let activeWriteOp = null;

  function isJobRunning() {
    if (!jobs) return false;
    if (typeof jobs.active === 'function') return Boolean(jobs.active());
    return Boolean(jobs.active);
  }

  return {
    'GET /versions': async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      try {
        const data = await versionSource.fetchVersions({ refresh });
        return serverLib.json(res, 200, {
          ...data,
          activeVersion: runtime.currentVersion(),
          installed: runtime.listVersions()
        });
      } catch (err) {
        return serverLib.json(res, 502, {
          ok: false,
          code: 'CATALOG_UNAVAILABLE',
          error: `failed to fetch versions: ${err && err.message ? err.message : err}`,
          activeVersion: runtime.currentVersion(),
          installed: runtime.listVersions(),
          distTags: {},
          latest: '',
          versions: []
        });
      }
    },

    'POST /versions/activate': async (req, res) => {
      if (activeWriteOp || isJobRunning()) {
        return serverLib.json(res, 409, { ok: false, error: 'another version operation is in progress' });
      }
      const body = (await serverLib.readBody(req, 64 * 1024)) || {};
      const version = typeof body.version === 'string' ? body.version.trim() : '';
      if (!version) {
        return serverLib.json(res, 400, { ok: false, error: 'version is required' });
      }
      const installed = runtime.listVersions();
      if (!installed.includes(version)) {
        return serverLib.json(res, 404, { ok: false, error: `version ${version} is not installed` });
      }
      activeWriteOp = 'activate';
      try {
        runtime.activateVersion(version);
        if (typeof onActivated === 'function') await onActivated(version);
        const restartTriggered = reconcileSupervisorAfterChange(supervisor);
        return serverLib.json(res, 200, {
          ok: true,
          activeVersion: version,
          installed: runtime.listVersions(),
          restartTriggered
        });
      } finally {
        activeWriteOp = null;
      }
    },

    'POST /install': async (req, res) => {
      if (activeWriteOp || isJobRunning()) {
        return serverLib.json(res, 409, { ok: false, error: 'an install or version operation is already running' });
      }
      if (typeof runtime.resolveNode === 'function' && !runtime.resolveNode().bin) {
        return serverLib.json(res, 409, { ok: false, error: 'no Node.js runtime available; restart the plugin to provision it' });
      }
      let body = {};
      try { body = (await serverLib.readBody(req, 64 * 1024)) || {}; } catch { /* empty body allowed */ }
      const requested = typeof body.version === 'string' && body.version.trim()
        ? body.version.trim()
        : (typeof getDefaultVersion === 'function' ? getDefaultVersion() : 'latest');

      const job = jobs.create('install');
      if (typeof jobs.active !== 'function') jobs.active = job.id;
      activeWriteOp = 'install';
      Promise.resolve()
        .then(() => installFn(jobs, job.id, { version: requested }))
        .then(async (result) => {
          const ver = (result && result.version) || runtime.currentVersion();
          if (typeof onActivated === 'function' && ver) await onActivated(ver);
          reconcileSupervisorAfterChange(supervisor);
        })
        .catch((err) => {
          jobs.log(job.id, `[error] ${err && err.message ? err.message : err}`);
        })
        .finally(() => {
          if (typeof jobs.active !== 'function') jobs.active = null;
          activeWriteOp = null;
        });

      return serverLib.json(res, 202, { ok: true, jobId: job.id, version: requested });
    }
  };
}

module.exports = {
  API_VERSION,
  isExactSemver,
  compareSemverDesc,
  fetchJsonWithProxy,
  createNpmVersionSource,
  createGithubReleaseVersionSource,
  resolveRequestedVersion,
  reconcileSupervisorAfterChange,
  createVersionRoutes
};
