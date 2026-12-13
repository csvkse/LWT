'use strict';

/**
 * Managed Node runtime and coderaft version trees.
 *
 * Layout (all inside the plugin data volume):
 *   runtime/node/bin/node          optional managed Node.js
 *   runtime/versions/<version>/    one node_modules tree per coderaft version
 *   runtime/current -> versions/<version>
 *   runtime/state.json             last known install state
 *
 * Version directories make upgrades reversible: a failed install never touches
 * the tree `current` points at, so rollback is a symlink flip.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { VOLUME_DIR, ensureDir, readJson, writeJsonAtomic } = require('./config');

const RUNTIME_DIR = path.join(VOLUME_DIR, 'runtime');
const VERSIONS_DIR = path.join(RUNTIME_DIR, 'versions');
const CURRENT_LINK = path.join(RUNTIME_DIR, 'current');
const STATE_PATH = path.join(RUNTIME_DIR, 'state.json');
const MANAGED_NODE = path.join(RUNTIME_DIR, 'node', 'bin', 'node');

function nodeInstalled() {
  return fs.existsSync(MANAGED_NODE);
}

function versionOf(binPath) {
  if (!binPath) return null;
  try {
    const result = spawnSync(binPath, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (result.status === 0) return (result.stdout || '').trim();
  } catch { /* binary missing or not executable */ }
  return null;
}

/**
 * Resolve a usable Node.js: managed copy first, then whichever `node` the
 * container PATH provides.
 * @returns {{ bin: string|null, version: string|null, managed: boolean }}
 */
function resolveNode() {
  if (nodeInstalled()) {
    return { bin: MANAGED_NODE, version: versionOf(MANAGED_NODE), managed: true };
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
    return fs.readdirSync(VERSIONS_DIR, { withFileTypes: true })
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
    const target = fs.readlinkSync(CURRENT_LINK);
    return path.basename(target);
  } catch {
    return null;
  }
}

/** Absolute path of the active node_modules tree, or null. */
function currentModulesDir() {
  const version = currentVersion();
  return version ? path.join(VERSIONS_DIR, version) : null;
}

function versionDir(version) {
  return path.join(VERSIONS_DIR, version);
}

/** Flip `current` to a version tree. Two-step rename handles overlay/Windows. */
function switchCurrent(version) {
  ensureDir(VERSIONS_DIR);
  const target = versionDir(version);
  if (!fs.existsSync(target)) throw new Error(`version tree not found: ${version}`);

  const tmpLink = `${CURRENT_LINK}.${process.pid}.tmp`;
  fs.rmSync(tmpLink, { force: true });
  fs.symlinkSync(path.relative(RUNTIME_DIR, target), tmpLink, 'dir');
  try {
    fs.renameSync(tmpLink, CURRENT_LINK);
  } catch {
    fs.rmSync(CURRENT_LINK, { force: true });
    fs.renameSync(tmpLink, CURRENT_LINK);
  }
  writeState({ currentVersion: version, switchedAt: new Date().toISOString() });
  return version;
}

function readState() {
  return readJson(STATE_PATH, {});
}

function writeState(patch) {
  const merged = { ...readState(), ...patch };
  writeJsonAtomic(STATE_PATH, merged, 0o600);
  return merged;
}

/** Remove every version tree except the active one. Best effort. */
function pruneVersions(keepVersion) {
  const keep = keepVersion || currentVersion();
  const removed = [];
  for (const version of listVersions()) {
    if (version === keep) continue;
    try {
      fs.rmSync(versionDir(version), { recursive: true, force: true });
      removed.push(version);
    } catch { /* in use or read-only; leave it for the next pass */ }
  }
  return removed;
}

/** Recursive byte size, used by the console status panel. */
function directorySize(dir) {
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
      total += directorySize(full);
    } else {
      try { total += fs.statSync(full).size; } catch { /* vanished */ }
    }
  }
  return total;
}

module.exports = {
  RUNTIME_DIR,
  VERSIONS_DIR,
  CURRENT_LINK,
  MANAGED_NODE,
  nodeInstalled,
  resolveNode,
  listVersions,
  currentVersion,
  currentModulesDir,
  versionDir,
  switchCurrent,
  readState,
  writeState,
  pruneVersions,
  directorySize
};
