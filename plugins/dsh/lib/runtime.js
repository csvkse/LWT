'use strict';

/**
 * Managed Node runtime and dsh version trees.
 *
 * Layout and symlink flip come from the shared library; this module adds the
 * dsh-specific lookups the bridge needs.
 *
 * @module dsh/runtime
 */

const fs = require('node:fs');
const path = require('node:path');
const { VOLUME_DIR } = require('./config');
const { resolveLib } = require('./runtime-lib');
const { createRuntime, detectLibc } = resolveLib('runtime');

const rt = createRuntime({ volumeDir: VOLUME_DIR });

const RUNTIME_DIR = rt.runtimeDir;
const VERSIONS_DIR = rt.versionsDir;
const CURRENT_LINK = rt.currentLink;
const MANAGED_NODE = rt.managedNode;

function resolveNode() {
  return rt.resolveNode();
}

function listVersions() {
  return rt.listVersions();
}

function currentVersion() {
  return rt.currentVersion();
}

function versionDir(version) {
  return rt.versionDir(version);
}

/**
 * Directory that owns the installed dependency tree. `current` is a symlink to
 * `versions/<ver>`; @deepseek-ai/dsh lives under its node_modules.
 */
function currentVersionRoot() {
  return CURRENT_LINK;
}

/** The dsh CLI entry inside the active tree, or null when not installed. */
function dshCli() {
  const candidate = path.join(CURRENT_LINK, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  return fs.existsSync(candidate) ? candidate : null;
}

function activateVersion(version) {
  return rt.activateVersion(version);
}

function pruneVersions(keep) {
  return rt.pruneVersions(keep);
}

function readState() {
  return rt.readState();
}

function writeState(patch) {
  return rt.writeState({ libc: detectLibc(), ...patch });
}

function dirSize(dir) {
  return rt.dirSize(dir);
}

/** Drop the shared TTL caches after an install/version switch writes files. */
function invalidateCache() {
  rt.invalidateCache();
}

module.exports = {
  RUNTIME_DIR,
  VERSIONS_DIR,
  CURRENT_LINK,
  MANAGED_NODE,
  resolveNode,
  listVersions,
  currentVersion,
  currentVersionRoot,
  versionDir,
  dshCli,
  activateVersion,
  pruneVersions,
  readState,
  writeState,
  dirSize,
  invalidateCache,
  nodeInstalled: () => rt.nodeInstalled()
};
