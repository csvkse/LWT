'use strict';

/**
 * Managed Orca server runtime trees under `<volume>/runtime`.
 *
 * Layout:
 *   <volume>/runtime/versions/<ver>/
 *     bin/orca-ide
 *     orcad/orcad-server.js
 *     orcad/.runtime-node
 *     runtimes/node-<hash>/bin/node
 *     web-client/web-index.html (+ assets/, web-client-files.json)
 *   <volume>/runtime/current -> versions/<ver>
 *
 * @module orca/runtime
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

function orcaHome() {
  return path.join(process.env.ORCA_VOLUME_DIR || VOLUME_DIR, 'home');
}

function orcaDataDir() {
  return path.join(process.env.ORCA_VOLUME_DIR || VOLUME_DIR, 'data');
}

function orcaConfigDir() {
  return path.join(process.env.ORCA_VOLUME_DIR || VOLUME_DIR, 'config');
}

function orcaCacheDir() {
  return path.join(process.env.ORCA_VOLUME_DIR || VOLUME_DIR, 'cache');
}

function versionDir(version) {
  return rt.versionDir(version);
}

function currentVersionFromLink() {
  return rt.currentVersion() || '';
}

function orcaCliPath(root) {
  return path.join(root || CURRENT_LINK, 'bin', 'orca-ide');
}

function orcadEntryPath(root) {
  return path.join(root || CURRENT_LINK, 'orcad', 'orcad-server.js');
}

function webClientDir(root) {
  return path.join(root || CURRENT_LINK, 'web-client');
}

function hasWebClient(root) {
  return fs.existsSync(path.join(webClientDir(root), 'web-index.html'));
}

function bundledNodePath(root) {
  const base = root || CURRENT_LINK;
  const hashFile = path.join(base, 'orcad', '.runtime-node');
  if (fs.existsSync(hashFile)) {
    try {
      const hash = fs.readFileSync(hashFile, 'utf8').trim();
      const candidate = path.join(base, 'runtimes', `node-${hash}`, 'bin', 'node');
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* fall through */ }
  }
  const runtimesDir = path.join(base, 'runtimes');
  if (fs.existsSync(runtimesDir)) {
    try {
      for (const entry of fs.readdirSync(runtimesDir)) {
        const candidate = path.join(runtimesDir, entry, 'bin', 'node');
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch { /* ignore */ }
  }
  return '';
}

function readOrcaVersionLabel(root) {
  const base = root || CURRENT_LINK;
  try {
    const file = path.join(base, 'VERSION');
    if (fs.existsSync(file)) {
      return fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
    }
  } catch { /* ignore */ }
  return '';
}

function orcaInstalled(root) {
  return fs.existsSync(orcadEntryPath(root)) && Boolean(bundledNodePath(root));
}

function archTuple() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const debArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  return { arch, debArch };
}

function activateVersion(version) {
  return rt.activateVersion(version);
}

function listVersions() {
  return rt.listVersions();
}

function readState() {
  return rt.readState();
}

function writeState(patch) {
  return rt.writeState({ ...patch, libc: detectLibc() });
}

function dirSize(dir) {
  return rt.dirSize(dir);
}

function invalidateCache() {
  return typeof rt.invalidateCache === 'function' ? rt.invalidateCache() : undefined;
}

module.exports = {
  RUNTIME_DIR,
  VERSIONS_DIR,
  CURRENT_LINK,
  detectLibc,
  archTuple,
  orcaHome,
  orcaDataDir,
  orcaConfigDir,
  orcaCacheDir,
  versionDir,
  currentVersionFromLink,
  orcaCliPath,
  orcadEntryPath,
  webClientDir,
  hasWebClient,
  bundledNodePath,
  readOrcaVersionLabel,
  orcaInstalled,
  activateVersion,
  listVersions,
  readState,
  writeState,
  dirSize,
  invalidateCache
};
