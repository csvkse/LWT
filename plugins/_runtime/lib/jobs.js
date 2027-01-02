'use strict';

/**
 * Shared async job registry and child-process helpers for LWT plugin bridges.
 *
 * Installation cannot run as a synchronous custom action: the platform wraps
 * plugin actions in a 30 second resilience timeout, while a cold `npm install`
 * takes minutes. Every long task therefore runs here in the background and the
 * UI polls the bridge's status endpoint.
 *
 * The registry is deliberately plain: a JSON file, an in-memory map, and the
 * rule that a restart turns stale `running` entries into `interrupted` so the
 * UI never waits forever.
 *
 * @module lwt-plugin-runtime/jobs
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readJson, writeJsonAtomic, ensureDir } = require('./config');

const API_VERSION = 1;

/**
 * @param {object} opts
 * @param {string} opts.jobsPath       Absolute path of the JSON state file.
 * @param {number} [opts.maxLogLines]  Retained log tail per job (default 200).
 * @param {string} [opts.successState] Terminal state used by this plugin's UI
 *                                     (default 'succeeded'; web-vscode uses 'completed').
 */
function createJobRegistry(opts) {
  if (!opts || typeof opts.jobsPath !== 'string' || opts.jobsPath.length === 0) {
    throw new TypeError('createJobRegistry: jobsPath is required');
  }
  const jobsPath = opts.jobsPath;
  const maxLogLines = Number.isInteger(opts.maxLogLines) && opts.maxLogLines > 0 ? opts.maxLogLines : 200;
  const successState = typeof opts.successState === 'string' && opts.successState ? opts.successState : 'succeeded';

  ensureDir(path.dirname(jobsPath));
  const jobs = readJson(jobsPath, {});

  // A bridge restart leaves running/queued jobs on disk with no process behind
  // them. Mark them interrupted so the UI stops polling.
  let changed = false;
  for (const [id, job] of Object.entries(jobs)) {
    if (job && (job.state === 'running' || job.state === 'queued')) {
      jobs[id] = { ...job, state: 'interrupted', error: 'bridge restarted during the job' };
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(jobsPath, jobs, 0o600);

  const maxHistoryJobs = Number.isInteger(opts.maxHistoryJobs) && opts.maxHistoryJobs > 0 ? opts.maxHistoryJobs : 20;

  function pruneHistory() {
    const finished = Object.values(jobs)
      .filter((j) => j && j.state !== 'running' && j.state !== 'queued')
      .sort((a, b) => String(b.finishedAt || b.startedAt || '').localeCompare(String(a.finishedAt || a.startedAt || '')));
    for (const stale of finished.slice(maxHistoryJobs)) {
      delete jobs[stale.id];
    }
  }

  function persist() {
    pruneHistory();
    writeJsonAtomic(jobsPath, jobs, 0o600);
  }

  function create(kind) {
    const id = `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const job = {
      id,
      kind,
      state: 'queued',
      percent: 0,
      message: 'queued',
      step: 'queued',
      log: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null
    };
    jobs[id] = job;
    persist();
    return job;
  }

  function update(id, patch) {
    const job = jobs[id];
    if (!job) return null;
    Object.assign(job, patch);
    persist();
    return job;
  }

  function log(id, text) {
    const job = jobs[id];
    if (!job) return;
    if (!Array.isArray(job.log)) job.log = [];
    for (const line of String(text).split(/\r?\n/)) {
      if (!line) continue;
      job.log.push(`[${new Date().toISOString()}] ${line}`);
    }
    if (job.log.length > maxLogLines) job.log.splice(0, job.log.length - maxLogLines);
  }

  function get(id) {
    return jobs[id] || null;
  }

  function latest(kind) {
    const candidates = Object.values(jobs).filter((job) => !kind || job.kind === kind);
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
  }

  function active() {
    return Object.values(jobs).find((job) => job.state === 'running' || job.state === 'queued') || null;
  }

  /** Absolute path of the JSON file, exposed for tests and diagnostics. */
  function statePath() {
    return jobsPath;
  }

  return { API_VERSION, create, update, log, get, latest, active, persist, statePath, successState, maxLogLines };
}

/**
 * Run a command, streaming output into a callback, resolving with the exit code.
 * Never rejects: spawn failures resolve with `{ code: -1, error }`.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {object} options
 * @param {string} options.cwd
 * @param {object} options.env
 * @param {(text: string) => void} options.onLog
 * @param {number} [options.timeoutMs]  SIGKILL after this idle budget.
 * @returns {Promise<{ code: number, error?: string }>}
 */
function run(command, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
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

    if (options.timeoutMs) {
      const timer = setTimeout(() => {
        options.onLog(`[timeout] ${command} exceeded ${options.timeoutMs}ms, terminating`);
        killTree(child);
      }, options.timeoutMs);
      timer.unref?.();
      child.on('close', () => clearTimeout(timer));
    }
  });
}

/**
 * Terminate a child and its descendants.
 *
 * SIGKILL alone does not stop a Windows process tree (`cmd.exe` survives and
 * keeps the pipes open), so Windows uses taskkill /T /F. On POSIX we spawn with
 * `detached: true` so the child leads its own process group and kill `-pid` to
 * terminate descendant processes holding inherited stdio pipes.
 */
function killTree(child) {
  if (!child || child.exitCode != null) return;
  try {
    if (process.platform === 'win32') {
      const { spawnSync } = require('node:child_process');
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      return;
    }
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  } catch { /* already gone */ }
}

/** npm entry point next to a resolved Node binary, falling back to PATH. */
function npmBinary(nodeBin) {
  if (nodeBin) {
    const dir = path.dirname(nodeBin);
    // Windows ships npm as a .cmd shim beside node.exe; POSIX has a plain `npm`.
    const names = process.platform === 'win32' ? ['npm.cmd', 'npm.exe', 'npm'] : ['npm'];
    for (const name of names) {
      const candidate = path.join(dir, name);
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* try next */ }
    }
  }
  return 'npm';
}

/**
 * Environment for an npm invocation. Extra mirrors and process overrides are
 * passed explicitly so a plugin that needs npmmirror-native prebuilds or a
 * volume-scoped HOME stays explicit about it.
 *
 * @param {object} opts
 * @param {string} opts.registry
 * @param {string} [opts.cacheDir]
 * @param {Record<string,string>} [opts.mirrors]  e.g. { npm_config_node_pty_binary_host_mirror: '...' }
 * @param {Record<string,string>} [opts.extraEnv] Applied last (HOME, PATH, npm_node_execpath).
 */
function npmEnv(opts) {
  const env = {
    ...process.env,
    npm_config_registry: opts.registry,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_progress: 'false',
    npm_config_update_notifier: 'false',
    npm_config_loglevel: 'warn'
  };
  if (opts.cacheDir) env.npm_config_cache = opts.cacheDir;
  for (const [key, value] of Object.entries(opts.mirrors || {})) {
    if (typeof value === 'string' && value) env[key] = value;
  }
  for (const [key, value] of Object.entries(opts.extraEnv || {})) {
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

/**
 * Execute an ordered list of install steps, keeping the job record in step.
 *
 * Each step: { name: string, percent: number, run: (ctx) => Promise<any> }
 * A throwing step stops the sequence; the caller owns failure bookkeeping.
 *
 * @param {Array<{name: string, percent: number, run: (ctx: object) => Promise<any>}>} steps
 * @param {ReturnType<createJobRegistry>} registry
 * @param {string} jobId
 * @param {object} [ctx]  Passed through to every step.
 */
async function executeSteps(steps, registry, jobId, ctx) {
  const context = ctx || {};
  const results = [];
  for (const step of steps) {
    registry.update(jobId, { state: 'running', percent: step.percent, step: step.name, message: step.name });
    registry.log(jobId, `== ${step.name}`);
    results.push(await step.run(context));
  }
  return results;
}

module.exports = {
  API_VERSION,
  createJobRegistry,
  run,
  npmBinary,
  npmEnv,
  executeSteps
};
