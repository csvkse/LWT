'use strict';

/**
 * Managed Node runtime and coderaft version trees.
 *
 * The layout and the symlink flip live in the shared runtime library. This
 * module only names the plugin volume and re-exports the shape the rest of the
 * bridge already consumes.
 *
 * @module web-vscode/runtime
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

function nodeInstalled() {
  return fs.existsSync(MANAGED_NODE);
}

function resolveNode() {
  return rt.resolveNode();
}

function listVersions() {
  return rt.listVersions();
}

function currentVersion() {
  return rt.currentVersion();
}

function currentModulesDir() {
  return rt.currentModulesDir();
}

function versionDir(version) {
  return rt.versionDir(version);
}

function switchCurrent(version) {
  return rt.activateVersion(version);
}

function readState() {
  return rt.readState();
}

function writeState(patch) {
  return rt.writeState({ libc: detectLibc(), ...patch });
}

function pruneVersions(keepVersion) {
  return rt.pruneVersions(keepVersion || rt.currentVersion());
}

function directorySize(dir) {
  return rt.dirSize(dir);
}

/** Drop the shared runtime's TTL caches after an install or switch. */
function invalidateCache() {
  rt.invalidateCache();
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
  directorySize,
  invalidateCache,
  detectLibc
};
