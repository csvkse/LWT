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

/**
 * @param {object} opts
 * @param {string} opts.volumeDir  Plugin data volume root.
 * @param {(bin: string) => string|null} [opts.versionOf]  Override the version probe (tests).
 */
function createRuntime(opts) {
  if (!opts || typeof opts.volumeDir !== 'string' || opts.volumeDir.length === 0) {
    throw new TypeError('createRuntime: volumeDir is required');
  }

  const runtimeDir = path.join(opts.volumeDir, 'runtime');
  const versionsDir = path.join(runtimeDir, 'versions');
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
    return fs.existsSync(managedNode);
  }

  /**
   * Resolve a usable Node.js: managed copy first, then whichever `node` the
   * container PATH provides. Never throws; `bin` is null when neither exists.
   * @returns {{ bin: string|null, version: string|null, managed: boolean }}
   */
  function resolveNode() {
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
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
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
    return version;
  }

  /** Remove every version tree except `keep` and the active one. Best effort. */
  function pruneVersions(keep) {
    const active = currentVersion();
    const removed = [];
    for (const version of listVersions()) {
      if (version === keep || version === active) continue;
      try {
        fs.rmSync(versionDir(version), { recursive: true, force: true });
        removed.push(version);
      } catch { /* in use or read-only; leave it for the next pass */ }
    }
    return removed;
  }

  /** Recursive byte size, used by console status panels. */
  function dirSize(dir) {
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
        total += dirSize(full);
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
    currentLink,
    managedNode,
    nodeInstalled,
    resolveNode,
    listVersions,
    currentVersion,
    currentModulesDir,
    versionDir,
    activateVersion,
    readState,
    writeState,
    pruneVersions,
    dirSize
  };
}

module.exports = { API_VERSION, createRuntime };
