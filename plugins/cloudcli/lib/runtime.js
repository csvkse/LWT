'use strict';

/**
 * Managed Node runtime and CloudCLI version trees.
 *
 * The layout and the symlink flip live in the shared runtime library. This
 * module names the plugin volume and adds the CloudCLI-specific lookups
 * (bundled agents, CloudCLI entry point) the rest of the bridge consumes.
 *
 * @module cloudcli/runtime
 */

const fs = require('node:fs');
const path = require('node:path');
const { VOLUME_DIR } = require('./config');
const { resolveLib } = require('./runtime-lib');
const { createRuntime, detectLibc, isMusl } = resolveLib('runtime');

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

/**
 * Volume-scoped HOME holding the persisted agent configuration (.claude,
 * .codex). CloudCLI runs with this as HOME; the PATH shims fall back to it when
 * the caller's HOME has no configuration of its own.
 */
function cloudcliHome() {
  return path.join(process.env.CLOUDCLI_VOLUME_DIR || RUNTIME_DIR, 'home');
}

function versionsRoot(version) {
  return rt.versionDir(version);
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
  const musl = path.join(currentVersionRoot(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-linux-${arch}-musl`, 'claude');
  const glibc = path.join(currentVersionRoot(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-linux-${arch}`, 'claude');
  const ordered = isMusl() ? [musl, glibc] : [glibc, musl];
  return [
    ...ordered,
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

/** Drop the shared runtime's cached `resolveNode` / `dirSize` results. */
function invalidateCache() {
  return typeof rt.invalidateCache === 'function' ? rt.invalidateCache() : undefined;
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
  detectLibc,
  isMusl,
  cloudcliHome,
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
  invalidateCache,
  replacePtyBinary
};
