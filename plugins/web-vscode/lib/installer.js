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
const { spawn } = require('node:child_process');
const { ensureDir, readJson, writeJsonAtomic } = require('./config');
const runtime = require('./runtime');

const JOBS_PATH = path.join(runtime.RUNTIME_DIR, 'jobs.json');
const MAX_LOG_LINES = 200;
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

class JobRegistry {
  constructor() {
    this.jobs = readJson(JOBS_PATH, {});
    this.reconcile();
  }

  /**
   * A bridge restart leaves running/queued jobs in jobs.json with no process
   * behind them. Mark them interrupted so the UI never waits forever.
   */
  reconcile() {
    let changed = false;
    for (const [id, job] of Object.entries(this.jobs)) {
      if (job.state === 'running' || job.state === 'queued') {
        this.jobs[id] = { ...job, state: 'interrupted', error: 'bridge restarted during the job' };
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  persist() {
    writeJsonAtomic(JOBS_PATH, this.jobs, 0o600);
  }

  create(kind) {
    const id = `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const job = {
      id,
      kind,
      state: 'queued',
      percent: 0,
      message: 'queued',
      logs: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null
    };
    this.jobs[id] = job;
    this.persist();
    return job;
  }

  update(id, patch) {
    const job = this.jobs[id];
    if (!job) return null;
    Object.assign(job, patch);
    this.persist();
    return job;
  }

  log(id, line) {
    const job = this.jobs[id];
    if (!job) return;
    for (const text of String(line).split(/\r?\n/)) {
      if (!text) continue;
      job.logs.push(`[${new Date().toISOString()}] ${text}`);
    }
    if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
  }

  get(id) {
    return this.jobs[id] || null;
  }

  latest(kind = 'install') {
    const candidates = Object.values(this.jobs).filter((job) => job.kind === kind);
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
  }

  active() {
    return Object.values(this.jobs).find((job) => job.state === 'running' || job.state === 'queued') || null;
  }
}

function runNpm(args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(options.npmBin, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      resolve({ code: -1, error: String(err && err.message) });
      return;
    }

    const onData = (chunk) => options.onLog(chunk.toString('utf8'));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      options.onLog(String(err && err.message));
      resolve({ code: -1, error: String(err && err.message) });
    });
    child.on('close', (code) => resolve({ code: code == null ? -1 : code }));

    const timer = setTimeout(() => {
      options.onLog(`[timeout] npm exceeded ${INSTALL_TIMEOUT_MS}ms, terminating`);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, INSTALL_TIMEOUT_MS);
    timer.unref?.();
    child.on('close', () => clearTimeout(timer));
  });
}

function npmBinary(nodeBin) {
  // Prefer the npm that ships next to the resolved Node. Managed runtimes get
  // their npm from the same tarball; system runtimes usually have it on PATH.
  const sibling = path.join(path.dirname(nodeBin), 'npm');
  if (fs.existsSync(sibling)) return sibling;
  return 'npm';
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
      const tail = (jobs.get(jobId)?.logs || []).slice(-8).join('\n');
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
