'use strict';

/**
 * dsh installer: an async job that lays down one version tree and activates it.
 *
 * The job registry, the child-process runner and the npm environment all come
 * from the shared library. What stays here is the only thing that is dsh's:
 * which package to install, how to verify it, and how to activate it.
 *
 * Steps: prepare -> npm install -> verify -> activate.
 *
 * @module dsh/installer
 */

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir, readJson, writeJsonAtomic } = require('./config');
const runtime = require('./runtime');
const { resolveLib } = require('./runtime-lib');

const jobsLib = resolveLib('jobs');

const JOBS_PATH = path.join(runtime.RUNTIME_DIR, 'jobs.json');
const MAX_LOG_LINES = 200;
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Adapter over the shared registry.
 *
 * The bridge treats `active` as a mutable field and `latest()` as
 * "most recently created", matching the other AI plugins.
 */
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

/** npm environment for this plugin: registry, cache and a volume-scoped HOME. */
function npmEnv(config) {
  const node = runtime.resolveNode();
  const volume = process.env.DSH_VOLUME_DIR || runtime.RUNTIME_DIR;
  return jobsLib.npmEnv({
    registry: config.npmRegistry,
    cacheDir: path.join(runtime.RUNTIME_DIR, 'npm-cache'),
    extraEnv: {
      HOME: path.join(volume, 'home'),
      PATH: `${path.dirname(node.bin || 'node')}:${process.env.PATH || ''}`,
      npm_node_execpath: node.bin || process.env.npm_node_execpath || ''
    }
  });
}

async function invokeNpm(registry, jobId, config, args, cwd) {
  const node = runtime.resolveNode();
  const npm = jobsLib.npmBinary(node.bin);
  return jobsLib.run(npm, args, {
    cwd,
    env: npmEnv(config),
    timeoutMs: INSTALL_TIMEOUT_MS,
    onLog: (text) => registry.log(jobId, text)
  });
}

/**
 * Verify an installed tree by asking the dsh CLI for its version.
 * A tree whose entry exists but cannot report a version is not usable.
 */
async function verifyTree(registry, jobId, versionRoot) {
  const cli = path.join(versionRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!fs.existsSync(cli)) throw new Error('dsh entry missing after install');

  const node = runtime.resolveNode();
  const result = await jobsLib.run(node.bin, [cli, '--version'], {
    cwd: versionRoot,
    env: npmEnv({ npmRegistry: 'https://registry.npmmirror.com', extraEnv: {} }),
    timeoutMs: 60 * 1000,
    onLog: (text) => registry.log(jobId, text)
  });
  if (result.code !== 0) throw new Error('dsh --version failed; the tree is not usable');
}

async function installDsh(registry, jobId) {
  const { loadConfig } = require('./config');
  const config = loadConfig();
  const version = config.dshVersion;
  const versionRoot = runtime.versionDir(version);

  try {
    registry.update(jobId, { state: 'running', percent: 5, step: 'prepare', message: `preparing ${version}` });
    ensureDir(runtime.VERSIONS_DIR);
    // Fresh tree every time: a partial install must never be activated.
    fs.rmSync(versionRoot, { recursive: true, force: true });
    ensureDir(versionRoot);
    writeJsonAtomic(path.join(versionRoot, 'package.json'), {
      name: `lwt-dsh-${version}`,
      private: true,
      version: '1.0.0'
    }, 0o600);

    registry.update(jobId, { percent: 15, step: 'npm install', message: 'npm install @deepseek-ai/dsh' });
    const install = await invokeNpm(
      registry, jobId, config,
      ['install', `@deepseek-ai/dsh@${version}`, '--omit=dev', '--no-audit', '--no-fund', '--loglevel=warn'],
      versionRoot
    );
    if (install.code !== 0) throw new Error(`npm install failed with exit code ${install.code}`);

    registry.update(jobId, { percent: 85, step: 'verify', message: 'verifying install' });
    await verifyTree(registry, jobId, versionRoot);

    registry.update(jobId, { percent: 95, step: 'activate', message: 'activating' });
    runtime.activateVersion(version);
    const pruned = runtime.pruneVersions(version);

    registry.update(jobId, {
      state: 'succeeded',
      percent: 100,
      step: 'done',
      message: `installed ${version}`,
      finishedAt: new Date().toISOString(),
      result: { version, pruned }
    });
    registry.log(jobId, `dsh ${version} installed and activated`);
  } catch (err) {
    // Never leave a half-installed tree in place; `current` still points at the
    // previous version, so the previous install keeps working.
    try { fs.rmSync(versionRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    registry.update(jobId, {
      state: 'failed',
      step: 'failed',
      message: 'install failed',
      error: String(err && err.message ? err.message : err),
      finishedAt: new Date().toISOString()
    });
    throw err;
  }
}

module.exports = { JobRegistry, installDsh, npmEnv };
