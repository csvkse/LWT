'use strict';

/**
 * Shared managed-runtime layout for LWT plugin bridges.
 *
 * Layout (all inside the plugin data volume):
 *   runtime/node/bin/node          optional managed Node.js
 *   runtime/versions/<version>/    one dependency tree per version
 *   runtime/current -> versions/<version>
 *   runtime/state.json             last known install state
 *
 * Version directories make upgrades reversible: a failed install never touches
 * the tree `current` points at, so rollback is a symlink flip.
 *
 * This module reads no LWT_* environment variables and writes no stdout.
 *
 * @module lwt-plugin-runtime/runtime
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ensureDir, readJson, writeJsonAtomic } = require('./config');

const API_VERSION = 1;

function detectLibc() {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readdirSync('/lib').some((name) => name.startsWith('ld-musl-')) ? 'musl' : 'glibc';
  } catch {
    return 'glibc';
  }
}

function isMusl() {
  return detectLibc() === 'musl';
}

/**
 * @param {object} opts
 * @param {string} opts.volumeDir  Plugin data volume root.
 * @param {(bin: string) => string|null} [opts.versionOf]  Override the version probe (tests).
 * @param {number} [opts.cacheTtlMs]  TTL for `resolveNode` / `dirSize` results. Default 60000; 0 disables.
 */
function createRuntime(opts) {
  if (!opts || typeof opts.volumeDir !== 'string' || opts.volumeDir.length === 0) {
    throw new TypeError('createRuntime: volumeDir is required');
  }

  const cacheTtlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0
    ? Number(opts.cacheTtlMs)
    : 60000;
  const nodeCache = { at: 0, value: null };
  const dirSizeCache = new Map();

  /**
   * Console pages poll `GET /status` every few seconds; without this cache each
   * poll walks thousands of `node_modules` files and spawns a shell, blocking the
   * single Node.js event loop that also serves the liveness probe.
   */
  function cacheGet(entry, compute) {
    if (cacheTtlMs === 0) return compute();
    const now = Date.now();
    if (entry.value !== null && now - entry.at < cacheTtlMs) return entry.value;
    entry.value = compute();
    entry.at = now;
    return entry.value;
  }

  /** Drop every cached probe; call after install, uninstall or version switch. */
  function invalidateCache() {
    nodeCache.value = null;
    nodeCache.at = 0;
    dirSizeCache.clear();
  }

  const runtimeDir = path.join(opts.volumeDir, 'runtime');
  const versionsDir = path.join(runtimeDir, 'versions');
  const stagingDir = path.join(runtimeDir, '.staging');
  const currentLink = path.join(runtimeDir, 'current');
  const statePath = path.join(runtimeDir, 'state.json');
  const managedNode = path.join(runtimeDir, 'node', 'bin', 'node');

  const versionOf = typeof opts.versionOf === 'function' ? opts.versionOf : defaultVersionOf;

  function defaultVersionOf(binPath) {
    if (!binPath) return null;
    try {
      const result = spawnSync(binPath, ['--version'], { encoding: 'utf8', timeout: 5000 });
      if (result.status === 0) return (result.stdout || '').trim();
    } catch { /* binary missing or not executable */ }
    return null;
  }

  function nodeInstalled() {
    return fs.existsSync(managedNode) && Boolean(versionOf(managedNode));
  }

  /**
   * Resolve a usable Node.js: managed copy first, then whichever `node` the
   * container PATH provides. Never throws; `bin` is null when neither exists.
   * @returns {{ bin: string|null, version: string|null, managed: boolean }}
   */
  function resolveNode() {
    return cacheGet(nodeCache, probeNode);
  }

  function probeNode() {
    if (nodeInstalled()) {
      return { bin: managedNode, version: versionOf(managedNode), managed: true };
    }
    try {
      const which = spawnSync('sh', ['-c', 'command -v node'], { encoding: 'utf8', timeout: 5000 });
      const bin = (which.stdout || '').trim();
      if (which.status === 0 && bin) {
        return { bin, version: versionOf(bin), managed: false };
      }
    } catch { /* no shell or no node */ }
    return { bin: null, version: null, managed: false };
  }

  function listVersions() {
    try {
      return fs.readdirSync(versionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.includes('.bak.'))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }

  /** Create an isolated staging directory under runtime/.staging for atomic install. */
  function createStagingDir(label = 'install') {
    ensureDir(stagingDir);
    const safe = String(label).replace(/[^a-zA-Z0-9._-]/g, '_');
    const dir = path.join(stagingDir, `${safe}-${process.pid}-${Date.now()}`);
    ensureDir(dir);
    return dir;
  }

  /**
   * Atomically commit a staged version tree into runtime/versions/<version>.
   * If the target already exists, move it to runtime/.staging/bak-... so an active
   * process is never disrupted in place and listVersions() never sees backup dirs.
   */
  function commitVersionTree(stagedPath, version) {
    ensureDir(versionsDir);
    ensureDir(stagingDir);
    const target = versionDir(version);
    let backupPath = null;
    if (fs.existsSync(target)) {
      backupPath = path.join(stagingDir, `bak-${version}-${process.pid}-${Date.now()}`);
      fs.renameSync(target, backupPath);
    }
    try {
      fs.renameSync(stagedPath, target);
    } catch (err) {
      if (backupPath && fs.existsSync(backupPath) && !fs.existsSync(target)) {
        try { fs.renameSync(backupPath, target); } catch { /* best effort */ }
      }
      throw err;
    }
    invalidateCache();
    return { versionDir: target, backupPath };
  }

  /** Clean up transient staging/backup directories under runtime/.staging. */
  function cleanupTransientDirs() {
    try {
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch { /* best effort */ }
  }

  /** Version that `current` points at, or null when no tree is installed. */
  function currentVersion() {
    try {
      return path.basename(fs.readlinkSync(currentLink));
    } catch {
      return null;
    }
  }

  function versionDir(version) {
    return path.join(versionsDir, version);
  }

  /** Absolute path of the active tree, or null. */
  function currentModulesDir() {
    const version = currentVersion();
    return version ? versionDir(version) : null;
  }

  function readState() {
    return readJson(statePath, {});
  }

  function writeState(patch) {
    const merged = { ...readState(), ...patch, updatedAt: new Date().toISOString() };
    writeJsonAtomic(statePath, merged, 0o600);
    return merged;
  }

  /**
   * Flip `current` to a version tree. Two-step rename handles overlay and
   * Windows, where renaming onto an existing link fails.
   * @throws when the target tree does not exist.
   */
  function activateVersion(version) {
    const target = versionDir(version);
    if (!fs.existsSync(target)) throw new Error(`version tree not found: ${version}`);
    ensureDir(runtimeDir);

    const tmpLink = `${currentLink}.${process.pid}.tmp`;
    fs.rmSync(tmpLink, { force: true });
    fs.symlinkSync(path.relative(runtimeDir, target), tmpLink, 'dir');
    try {
      fs.renameSync(tmpLink, currentLink);
    } catch {
      fs.rmSync(currentLink, { force: true });
      fs.renameSync(tmpLink, currentLink);
    }
    writeState({ currentVersion: version, switchedAt: new Date().toISOString() });
    invalidateCache();
    return version;
  }

  /**
   * Remove old version trees. When `maxKept` is omitted, removes every tree
   * except `keep` and `active` (legacy behavior). When `maxKept >= 1` is passed,
   * retains up to `maxKept` most recently modified trees (always preserving `keep` and `active`).
   */
  function pruneVersions(keep, maxKept) {
    const active = currentVersion();
    const all = listVersions();
    const pinned = new Set([keep, active].filter(Boolean));
    const candidates = all
      .filter((v) => !pinned.has(v))
      .map((v) => {
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(versionDir(v)).mtimeMs; } catch { /* ignore */ }
        return { v, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keepExtra = Number.isInteger(maxKept) && maxKept >= 1
      ? Math.max(0, maxKept - pinned.size)
      : 0;
    const toRemove = candidates.slice(keepExtra);
    const removed = [];
    for (const item of toRemove) {
      try {
        fs.rmSync(versionDir(item.v), { recursive: true, force: true });
        removed.push(item.v);
      } catch { /* in use or read-only; leave it for the next pass */ }
    }
    invalidateCache();
    return removed;
  }

  /** Recursive byte size, used by console status panels. Results are TTL-cached. */
  function dirSize(dir) {
    if (cacheTtlMs === 0) return scanDirSize(dir);
    const key = path.resolve(dir);
    let entry = dirSizeCache.get(key);
    if (!entry) {
      entry = { at: 0, value: null };
      dirSizeCache.set(key, entry);
    }
    return cacheGet(entry, () => scanDirSize(dir));
  }

  function scanDirSize(dir) {
    let total = 0;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        total += scanDirSize(full);
      } else {
        try { total += fs.statSync(full).size; } catch { /* vanished mid-scan */ }
      }
    }
    return total;
  }

  return {
    API_VERSION,
    runtimeDir,
    versionsDir,
    stagingDir,
    currentLink,
    managedNode,
    nodeInstalled,
    resolveNode,
    listVersions,
    currentVersion,
    currentModulesDir,
    versionDir,
    createStagingDir,
    commitVersionTree,
    cleanupTransientDirs,
    activateVersion,
    readState,
    writeState,
    pruneVersions,
    dirSize,
    invalidateCache
  };
}

module.exports = { API_VERSION, createRuntime, detectLibc, isMusl };
