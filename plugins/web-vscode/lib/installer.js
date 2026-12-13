'use strict';

/**
 * Async job registry and coderaft installer.
 *
 * Installation cannot be a synchronous custom action: the platform wraps plugin
 * actions in a 30 second resilience timeout, while a cold `npm install` takes
 * 20-60 seconds. Every long task runs here in the background and the UI polls
 * `install/status`.
 *
 * Steps, each reported with a percentage and the last log lines:
 *   install   npm install coderaft@<version> into a fresh version tree
 *   verify    read the entry file and confirm the CLI reports a version
 *   switch    flip `current` to the new version tree
 */

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir, readJson, writeJsonAtomic } = require('./config');
const runtime = require('./runtime');
const { resolveLib } = require('./runtime-lib');

const jobsLib = resolveLib('jobs');

const JOBS_PATH = path.join(runtime.RUNTIME_DIR, 'jobs.json');
const MAX_LOG_LINES = 200;
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Thin adapter over the shared job registry.
 *
 * Two names are this plugin's own contract: `latest(kind)` sorts by start time,
 * and `active()` is a method rather than the field cloudcli uses. Keeping both
 * here means neither quirk has to reach the shared library.
 */
class JobRegistry {
  constructor() {
    this._inner = jobsLib.createJobRegistry({ jobsPath: JOBS_PATH, maxLogLines: MAX_LOG_LINES });
    this.jobs = readJson(JOBS_PATH, {});
  }

  persist() {
    this._inner.persist();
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

  log(id, text) {
    this._inner.log(id, text);
  }

  get(id) {
    return this._inner.get(id);
  }

  latest(kind = 'install') {
    return this._inner.latest(kind);
  }

  active() {
    return this._inner.active();
  }
}

/**
 * Run npm with this plugin's install budget. Delegates to the shared runner so
 * timeout handling (including the Windows process-tree kill) is identical to
 * every other bridge.
 */
function runNpm(args, options) {
  return jobsLib.run(options.npmBin, args, {
    cwd: options.cwd,
    env: options.env,
    onLog: options.onLog,
    timeoutMs: INSTALL_TIMEOUT_MS
  });
}

function npmBinary(nodeBin) {
  return jobsLib.npmBinary(nodeBin);
}

/** Entry/CLI path inside an installed coderaft tree. */
function coderaftCli(modulesDir) {
  return path.join(modulesDir, 'node_modules', 'coderaft', 'dist', 'cli.mjs');
}

function coderaftPackageJson(modulesDir) {
  return path.join(modulesDir, 'node_modules', 'coderaft', 'package.json');
}

function isInstalled(modulesDir) {
  return Boolean(modulesDir) && fs.existsSync(coderaftCli(modulesDir));
}

async function installCoderaft(jobs, jobId, options) {
  const { nodeBin, version, registry } = options;
  const target = runtime.versionDir(version);
  const parent = path.dirname(target);
  ensureDir(parent);

  try {
    jobs.update(jobId, { state: 'running', percent: 5, message: `preparing ${version}` });
    jobs.log(jobId, `node: ${nodeBin}`);
    jobs.log(jobId, `target: ${target}`);

    // Fresh tree every time: a partial install must never be activated.
    fs.rmSync(target, { recursive: true, force: true });
    ensureDir(target);
    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({
      name: `lwt-coderaft-${version}`,
      private: true,
      version: '1.0.0'
    }, null, 2), 'utf8');

    jobs.update(jobId, { percent: 15, message: 'npm install coderaft' });
    const env = {
      ...process.env,
      npm_config_registry: registry,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_loglevel: 'error',
      npm_config_cache: path.join(runtime.RUNTIME_DIR, 'npm-cache')
    };

    const result = await runNpm(
      ['install', '--no-audit', '--no-fund', '--loglevel=error', `coderaft@${version}`],
      { cwd: target, env, npmBin: npmBinary(nodeBin), onLog: (line) => jobs.log(jobId, line) }
    );

    if (result.code !== 0) {
      const tail = (jobs.get(jobId)?.log || []).slice(-8).join('\n');
      throw new Error(`npm install failed (exit ${result.code})\n${tail}`);
    }

    jobs.update(jobId, { percent: 80, message: 'verifying install' });
    if (!isInstalled(target)) throw new Error('coderaft entry missing after install');

    const packageJson = readJson(coderaftPackageJson(target), {});
    jobs.log(jobId, `installed coderaft ${packageJson.version || 'unknown'}`);

    jobs.update(jobId, { percent: 92, message: 'activating' });
    runtime.switchCurrent(version);
    runtime.pruneVersions(version);

    jobs.update(jobId, {
      state: 'completed',
      percent: 100,
      message: `installed ${version}`,
      finishedAt: new Date().toISOString()
    });
    return { version, cli: coderaftCli(target) };
  } catch (err) {
    // Never leave a half-installed tree in place; `current` still points at the
    // previous version, so the previous IDE keeps working.
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ }
    jobs.update(jobId, {
      state: 'failed',
      message: 'install failed',
      error: String(err && err.message ? err.message : err),
      finishedAt: new Date().toISOString()
    });
    throw err;
  }
}

module.exports = {
  JobRegistry,
  installCoderaft,
  coderaftCli,
  isInstalled
};
