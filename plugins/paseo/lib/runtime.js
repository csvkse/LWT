'use strict';

/**
 * Managed Node runtime and `@getpaseo/cli` version trees.
 *
 * @module paseo/runtime
 */

const fs = require('node:fs');
const path = require('node:path');
const { VOLUME_DIR } = require('./config');
const { resolveLib } = require('./runtime-lib');
const { createRuntime, detectLibc } = resolveLib('runtime');

const rt = createRuntime({ volumeDir: VOLUME_DIR });

const RUNTIME_DIR = rt.runtimeDir;
const NODE_BIN = rt.managedNode;
const VERSIONS_DIR = rt.versionsDir;
const CURRENT_LINK = rt.currentLink;
const NPM_CLI = path.join(RUNTIME_DIR, 'node', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');

function nodeInstalled() {
  return rt.nodeInstalled();
}

function nodeVersion() {
  return rt.resolveNode().version;
}

function resolveNode() {
  return rt.resolveNode();
}

function resolveNpm(node) {
  const binDir = path.dirname(node.bin);
  const candidates = [
    path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { kind: 'cli', path: candidate };
  }
  return { kind: 'command', path: process.platform === 'win32' ? 'npm.cmd' : 'npm' };
}

/** Volume-scoped HOME holding `.paseo` config, logs, and agent states. */
function pluginHome() {
  return path.join(process.env.PASEO_VOLUME_DIR || VOLUME_DIR, 'home');
}

/** `PASEO_HOME` directory (`<volume>/home/.paseo`). */
function paseoHome() {
  return path.join(pluginHome(), '.paseo');
}

function versionsRoot(version) {
  return rt.versionDir(version);
}

function currentVersionRoot() {
  return CURRENT_LINK;
}

function currentRoot() {
  return path.join(CURRENT_LINK, 'node_modules', '@getpaseo', 'cli');
}

/** Resolve the `@getpaseo/cli` executable entry script. */
function paseoEntry(root) {
  const base = root || currentRoot();
  const candidates = [
    path.join(base, 'bin', 'paseo'),
    path.join(base, 'dist', 'index.js'),
    path.join(CURRENT_LINK, 'node_modules', '.bin', 'paseo')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function readState() {
  return rt.readState();
}

function writeState(patch) {
  return rt.writeState({ ...patch, libc: detectLibc() });
}

function currentVersionFromLink() {
  return rt.currentVersion() || '';
}

function activateVersion(version) {
  return rt.activateVersion(version);
}

function listVersions() {
  return rt.listVersions();
}

function pruneVersions(keep) {
  return rt.pruneVersions(keep);
}

function dirSize(dir) {
  return rt.dirSize(dir);
}

function invalidateCache() {
  return typeof rt.invalidateCache === 'function' ? rt.invalidateCache() : undefined;
}

/**
 * Patch glibc-only `node-pty` prebuilds with the musl binary so PTY terminals
 * work inside Alpine Linux containers.
 */
function replacePtyBinary(versionRoot, muslBinaryPath) {
  const candidates = [
    path.join(versionRoot, 'node_modules', 'node-pty', 'prebuilds', 'linux-x64', 'pty.node'),
    path.join(versionRoot, 'node_modules', 'node-pty', 'prebuilds', 'linux-arm64', 'pty.node'),
    path.join(versionRoot, 'node_modules', '@getpaseo', 'server', 'node_modules', 'node-pty', 'prebuilds', 'linux-x64', 'pty.node'),
    path.join(versionRoot, 'node_modules', '@getpaseo', 'server', 'node_modules', 'node-pty', 'prebuilds', 'linux-arm64', 'pty.node')
  ];
  let replaced = false;
  for (const target of candidates) {
    const prebuildDir = path.dirname(path.dirname(target));
    if (!fs.existsSync(prebuildDir)) continue;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(muslBinaryPath, target);
      fs.chmodSync(target, 0o644);
      replaced = true;
    } catch { /* candidate not writable */ }
  }
  return replaced;
}

module.exports = {
  RUNTIME_DIR,
  NODE_BIN,
  NPM_CLI,
  VERSIONS_DIR,
  CURRENT_LINK,
  detectLibc,
  pluginHome,
  paseoHome,
  versionsRoot,
  currentRoot,
  currentVersionRoot,
  paseoEntry,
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
  invalidateCache,
  replacePtyBinary
};
