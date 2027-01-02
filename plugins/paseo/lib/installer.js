'use strict';

/**
 * Background installer and CLI shim publisher for Paseo (`@getpaseo/cli`).
 *
 * @module paseo/installer
 */

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir, readJson, writeJsonAtomic } = require('./config');
const runtime = require('./runtime');
const { resolveLib } = require('./runtime-lib');

const jobsLib = resolveLib('jobs');
const versionsLib = resolveLib('versions');

const JOBS_PATH = path.join(runtime.RUNTIME_DIR, 'jobs.json');
const MAX_LOG_LINES = 200;
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
const SHIM_DIR_CANDIDATES = ['/usr/local/sbin', '/usr/local/bin'];

const run = jobsLib.run;

class JobRegistry {
  constructor() {
    this._inner = jobsLib.createJobRegistry({ jobsPath: JOBS_PATH, maxLogLines: MAX_LOG_LINES });
    this.active = null;
    this.jobs = readJson(JOBS_PATH, {});
  }

  persist() { this._inner.persist(); }
  get(id) { return this._inner.get(id); }
  latest() {
    const ids = Object.keys(this.jobs);
    return ids.length ? this.get(ids[ids.length - 1]) : null;
  }
  create(kind) {
    const job = this._inner.create(kind);
    this.jobs[job.id] = job;
    return job;
  }
  update(id, patch) {
    const job = this._inner.update(id, patch);
    if (job) this.jobs[id] = job;
    return job;
  }
  log(id, text) { this._inner.log(id, text); }
}

function npmEnv(config) {
  const node = runtime.resolveNode();
  return jobsLib.npmEnv({
    registry: config.npmRegistry,
    mirrors: {
      npm_config_node_pty_binary_host_mirror: (config.binaryMirrors || {})['node-pty'],
      npm_config_prebuild_install_cache: path.join(runtime.RUNTIME_DIR, 'prebuild-cache')
    },
    extraEnv: {
      PATH: `${path.dirname(node.bin)}:${process.env.PATH || ''}`,
      HOME: runtime.pluginHome(),
      npm_node_execpath: node.bin
    }
  });
}

async function invokeNpm(registry, jobId, config, args, cwd) {
  const node = runtime.resolveNode();
  const npm = runtime.resolveNpm(node);
  const command = npm.kind === 'cli' ? node.bin : npm.path;
  const commandArgs = npm.kind === 'cli' ? [npm.path, ...args] : args;
  return run(command, commandArgs, {
    cwd,
    env: npmEnv(config),
    timeoutMs: INSTALL_TIMEOUT_MS,
    onLog: (text) => registry.log(jobId, text)
  });
}

function isMuslHost() {
  try {
    return require('node:fs').readdirSync('/lib').some((f) => f.startsWith('ld-musl-'));
  } catch {
    return false;
  }
}

async function fetchMuslPty(registry, jobId, config) {
  // glibc hosts (Debian/Ubuntu) must keep node-pty's own prebuild.
  if (!isMuslHost()) return null;
  if (process.platform !== 'linux') return null;

  const cacheDir = path.join(runtime.RUNTIME_DIR, 'pty-musl');
  ensureDir(cacheDir);
  const done = path.join(cacheDir, 'pty.node');
  if (fs.existsSync(done)) return done;

  const pkg = '@homebridge/node-pty-prebuilt-multiarch@0.15.0';
  const pack = await invokeNpm(registry, jobId, config, ['pack', pkg, '--silent'], cacheDir);
  if (pack.code !== 0) {
    registry.log(jobId, '[warn] failed to download musl PTY prebuild; continuing with default node-pty');
    return null;
  }
  const tgz = fs.readdirSync(cacheDir).find((f) => f.endsWith('.tgz'));
  if (!tgz) return null;
  const tar = await run('tar', ['-xzf', path.join(cacheDir, tgz), '-C', cacheDir], {
    cwd: cacheDir, env: process.env, onLog: (t) => registry.log(jobId, t)
  });
  if (tar.code !== 0) return null;

  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const candidates = [
    path.join(cacheDir, 'package', 'prebuilds', `linux-musl-${arch}`, 'pty.node'),
    path.join(cacheDir, 'package', 'prebuilds', 'linux-musl-x64', 'pty.node'),
    path.join(cacheDir, 'package', 'prebuilds', 'linux-musl-arm64', 'pty.node')
  ];
  const source = candidates.find((p) => fs.existsSync(p));
  if (!source) return null;
  fs.copyFileSync(source, done);
  return done;
}

async function verifyInstall(registry, jobId, versionRoot) {
  const entry = runtime.paseoEntry(path.join(versionRoot, 'node_modules', '@getpaseo', 'cli'));
  if (!fs.existsSync(entry)) {
    throw new Error(`Paseo CLI entry missing after npm install: ${entry}`);
  }
  const node = runtime.resolveNode();
  const result = await run(node.bin, [entry, '--version'], {
    cwd: versionRoot,
    env: {
      ...process.env,
      PASEO_HOME: runtime.paseoHome(),
      PATH: `${path.dirname(node.bin)}:${process.env.PATH || ''}`
    },
    timeoutMs: 30 * 1000,
    onLog: (text) => registry.log(jobId, text)
  });
  if (result.code !== 0) {
    throw new Error(`paseo --version failed with exit code ${result.code}`);
  }
}

function isWritableDir(dir) {
  if (!dir) return false;
  try {
    ensureDir(dir);
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function pickShimDir(preferred) {
  const userBin = path.join(process.env.HOME || '/root', '.local', 'bin');
  const candidates = [preferred, ...SHIM_DIR_CANDIDATES, userBin].filter(Boolean);
  for (const dir of candidates) {
    if (isWritableDir(dir)) return dir;
  }
  return null;
}

/** Publish a LF-only `paseo` CLI shim so container terminals can run `paseo ls`. */
function publishPaseoCli(config, registry, jobId) {
  const entry = runtime.paseoEntry();
  if (!fs.existsSync(entry)) return { shimDir: null, shimPath: null };
  const shimDir = pickShimDir(config.cliShimDir);
  if (!shimDir) return { shimDir: null, shimPath: null };

  const node = runtime.resolveNode();
  const shimPath = path.join(shimDir, 'paseo');
  const script = [
    '#!/bin/sh',
    '# Managed by LWT paseo plugin',
    `if [ -z "$PASEO_HOME" ]; then export PASEO_HOME='${runtime.paseoHome()}'; fi`,
    `exec '${node.bin}' '${entry}' "$@"`,
    ''
  ].join('\n');

  fs.writeFileSync(shimPath, script, { encoding: 'utf8', mode: 0o755 });
  try { fs.chmodSync(shimPath, 0o755); } catch { /* Windows fallback */ }
  registry?.log?.(jobId, `published paseo CLI shim at ${shimPath}`);
  return { shimDir, shimPath };
}

function unpublishPaseoCli(preferredDir) {
  const userBin = path.join(process.env.HOME || '/root', '.local', 'bin');
  const dirs = new Set([preferredDir, ...SHIM_DIR_CANDIDATES, userBin].filter(Boolean));
  const removed = [];
  for (const dir of dirs) {
    const file = path.join(dir, 'paseo');
    try {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('Managed by LWT paseo plugin')) {
        fs.unlinkSync(file);
        removed.push(file);
      }
    } catch { /* ignore */ }
  }
  return removed;
}

function createVersionSource(loadConfigFn) {
  return versionsLib.createNpmVersionSource({
    packageName: '@getpaseo/cli',
    getRegistry: () => {
      const cfg = typeof loadConfigFn === 'function' ? loadConfigFn() : loadConfigFn;
      return (cfg && cfg.npmRegistry) || 'https://registry.npmmirror.com';
    }
  });
}

async function installPaseo(registry, jobId, options = {}) {
  const { loadConfig } = require('./config');
  const config = loadConfig();
  const requested = String((options && options.version) || config.paseoVersion || 'latest').trim() || 'latest';
  registry.update(jobId, { state: 'running', step: 'resolve', percent: 3 });
  const resolved = await versionsLib.resolveRequestedVersion(requested, createVersionSource(loadConfig));
  const version = resolved.version;
  if (resolved.resolvedFromTag) {
    registry.log(jobId, `resolved ${resolved.resolvedFromTag} -> ${version}`);
  }
  const versionRoot = runtime.versionsRoot(version);

  registry.update(jobId, { state: 'running', step: 'prepare', percent: 5 });
  ensureDir(runtime.VERSIONS_DIR);
  fs.rmSync(versionRoot, { recursive: true, force: true });
  ensureDir(versionRoot);

  const node = runtime.resolveNode();
  registry.log(jobId, `installing @getpaseo/cli@${version} with Node.js ${node.version} (${node.managed ? 'managed' : 'system'})`);
  writeJsonAtomic(path.join(versionRoot, 'package.json'), {
    name: 'paseo-runtime',
    private: true,
    version: '0.0.0'
  }, 0o644);

  registry.update(jobId, { step: 'npm install', percent: 15 });
  const install = await invokeNpm(
    registry, jobId, config,
    ['install', `@getpaseo/cli@${version}`, '--omit=dev', '--no-audit', '--no-fund', '--loglevel=warn'],
    versionRoot
  );
  if (install.code !== 0) throw new Error(`npm install failed with exit code ${install.code}`);

  registry.update(jobId, { step: 'patch native modules', percent: 75 });
  const muslPty = await fetchMuslPty(registry, jobId, config);
  if (muslPty && runtime.replacePtyBinary(versionRoot, muslPty)) {
    registry.log(jobId, 'patched node-pty with musl prebuild');
  } else if (!muslPty) {
    registry.log(jobId, 'skipping musl PTY patch (non-musl host)');
  }

  registry.update(jobId, { step: 'verify', percent: 85 });
  await verifyInstall(registry, jobId, versionRoot);

  registry.update(jobId, { step: 'activate', percent: 95 });
  runtime.activateVersion(version);
  const pruned = runtime.pruneVersions(version, 3);

  let cliPublish = { shimDir: null, shimPath: null };
  if (config.exposeCliOnPath !== false) {
    cliPublish = publishPaseoCli(config, registry, jobId);
  }

  registry.update(jobId, {
    state: 'succeeded',
    step: 'done',
    percent: 100,
    finishedAt: new Date().toISOString(),
    result: { version, prunedVersions: pruned, cli: cliPublish }
  });
  registry.log(jobId, `paseo ${version} installed and activated`);
}

module.exports = {
  JobRegistry,
  SHIM_DIR_CANDIDATES,
  installPaseo,
  createVersionSource,
  npmEnv,
  publishPaseoCli,
  unpublishPaseoCli
};
