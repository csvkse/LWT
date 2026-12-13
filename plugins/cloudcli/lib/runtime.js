'use strict';

/**
 * Managed runtime layout for CloudCLI inside the plugin data volume.
 *
 * Versioned installs keep the previous working tree until a new one passes the
 * verification probe, which is what makes rollback a symlink flip instead of a
 * re-download.
 *
 *   runtime/node/                  managed Node.js (musl build, see boot.sh)
 *   runtime/versions/<ver>/        one npm install per pinned CloudCLI version
 *   runtime/current -> versions/<ver>
 *   runtime/state.json             active version + install metadata
 */

const fs = require('node:fs');
const path = require('node:path');
const { VOLUME_DIR, ensureDir, readJson, writeJsonAtomic } = require('./config');

const RUNTIME_DIR = path.join(VOLUME_DIR, 'runtime');
const NODE_BIN = path.join(RUNTIME_DIR, 'node', 'bin', 'node');
const NPM_CLI = path.join(RUNTIME_DIR, 'node', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
const VERSIONS_DIR = path.join(RUNTIME_DIR, 'versions');
const CURRENT_LINK = path.join(RUNTIME_DIR, 'current');
const STATE_PATH = path.join(RUNTIME_DIR, 'state.json');

function nodeInstalled() {
  try {
    fs.accessSync(NODE_BIN, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

let cachedNodeVersion = null;

/** `v22.24.0` of the managed runtime, or null when it is not installed. */
function nodeVersion() {
  if (cachedNodeVersion !== null) return cachedNodeVersion || null;
  if (!nodeInstalled()) {
    cachedNodeVersion = '';
    return null;
  }
  try {
    const out = require('node:child_process').execFileSync(NODE_BIN, ['--version'], {
      encoding: 'utf8',
      timeout: 5000
    }).trim();
    cachedNodeVersion = out;
    return out;
  } catch {
    cachedNodeVersion = '';
    return null;
  }
}

/**
 * Node.js used to run CloudCLI and npm.
 *
 * The managed runtime is preferred because its version is pinned in the plugin
 * settings and its ABI is known to match the prebuilds pulled during install.
 * A development image that already ships Node.js falls back to it, and the
 * caller is told which one is in play so status output stays honest.
 */
function resolveNode() {
  if (nodeInstalled()) {
    return { bin: NODE_BIN, managed: true, version: nodeVersion() };
  }
  return { bin: process.execPath, managed: false, version: process.version };
}

/** npm entry point next to a resolved Node.js binary. */
function resolveNpm(node) {
  const binDir = path.dirname(node.bin);
  const candidates = [
    // Managed official Node layout: node/bin/node + node/lib/node_modules/npm
    path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    // Windows/global installs: node/node_modules/npm
    path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { kind: 'cli', path: candidate };
  }
  return { kind: 'command', path: process.platform === 'win32' ? 'npm.cmd' : 'npm' };
}

function versionsRoot(version) {
  return path.join(VERSIONS_DIR, version);
}

/** The directory CloudCLI is actually started from: the `current` link. */
function currentRoot() {
  return path.join(CURRENT_LINK, 'node_modules', '@cloudcli-ai', 'cloudcli');
}

function cloudcliEntry(root) {
  return path.join(root || currentRoot(), 'dist-server', 'server', 'index.js');
}

/**
 * Directory that owns the installed dependency tree. `current` is a symlink to
 * `versions/<ver>`, and node_modules lives at its root — not under the
 * @cloudcli-ai/cloudcli package.
 */
function currentVersionRoot() {
  return CURRENT_LINK;
}

/**
 * Claude Code CLI shipped inside CloudCLI's own SDK packages. CloudCLI looks
 * this up as `claude` on PATH when nothing is configured, which fails in a
 * container that has no global install, so the bridge points it at the bundled
 * binary instead.
 */
function bundledClaudeCandidates() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  return [
    path.join(currentVersionRoot(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-linux-${arch}-musl`, 'claude'),
    path.join(currentVersionRoot(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-linux-${arch}`, 'claude'),
    path.join(currentVersionRoot(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'cli.js')
  ];
}

function findBundledClaude() {
  for (const candidate of bundledClaudeCandidates()) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* try next */ }
  }
  return null;
}

function readState() {
  return readJson(STATE_PATH, {});
}

function writeState(patch) {
  const next = { ...readState(), ...patch, updatedAt: new Date().toISOString() };
  writeJsonAtomic(STATE_PATH, next, 0o644);
  return next;
}

function currentVersionFromLink() {
  try {
    const target = fs.readlinkSync(CURRENT_LINK);
    return path.basename(target);
  } catch {
    return '';
  }
}

/** Point `current` at a version directory, keeping the old tree for rollback. */
function activateVersion(version) {
  const target = versionsRoot(version);
  fs.accessSync(target);
  ensureDir(RUNTIME_DIR);
  const tmpLink = `${CURRENT_LINK}.${process.pid}.tmp`;
  try { fs.unlinkSync(tmpLink); } catch { /* not there */ }
  fs.symlinkSync(path.relative(RUNTIME_DIR, target), tmpLink, 'dir');
  try {
    fs.renameSync(tmpLink, CURRENT_LINK);
  } catch (err) {
    // Windows and some overlay filesystems cannot rename onto an existing link.
    try { fs.unlinkSync(CURRENT_LINK); } catch { /* ignore */ }
    fs.renameSync(tmpLink, CURRENT_LINK);
  }
  writeState({ activeVersion: version, activatedAt: new Date().toISOString() });
  return CURRENT_LINK;
}

function listVersions() {
  try {
    return fs.readdirSync(VERSIONS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** Remove sibling version trees, keeping `keep` and the currently active one. */
function pruneVersions(keep) {
  const active = currentVersionFromLink();
  const removed = [];
  for (const version of listVersions()) {
    if (version === keep || version === active) continue;
    try {
      fs.rmSync(versionsRoot(version), { recursive: true, force: true });
      removed.push(version);
    } catch { /* leave it; disk pressure will be reported separately */ }
  }
  return removed;
}

/** Recursive size in bytes, tolerant of unreadable entries. */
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
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += dirSize(full);
      else total += fs.statSync(full).size;
    } catch { /* skip */ }
  }
  return total;
}

/** Patch the loader of a glibc-only native module to use a musl prebuild. */
function replacePtyBinary(versionRoot, muslBinaryPath) {
  const candidates = [
    path.join(versionRoot, 'node_modules', 'node-pty', 'prebuilds', 'linux-x64', 'pty.node'),
    path.join(versionRoot, 'node_modules', 'node-pty', 'prebuilds', 'linux-arm64', 'pty.node')
  ];
  let replaced = false;
  for (const target of candidates) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(muslBinaryPath, target);
      fs.chmodSync(target, 0o644);
      replaced = true;
    } catch { /* candidate not present */ }
  }
  return replaced;
}

module.exports = {
  RUNTIME_DIR,
  NODE_BIN,
  NPM_CLI,
  VERSIONS_DIR,
  CURRENT_LINK,
  versionsRoot,
  currentRoot,
  currentVersionRoot,
  bundledClaudeCandidates,
  findBundledClaude,
  cloudcliEntry,
  nodeInstalled,
  nodeVersion,
  resolveNode,
  resolveNpm,
  readState,
  writeState,
  activateVersion,
  currentVersionFromLink,
  listVersions,
  pruneVersions,
  dirSize,
  replacePtyBinary
};
