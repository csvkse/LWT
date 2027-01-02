'use strict';

/**
 * Shared long-lived sidecar supervisor for LWT plugin bridges.
 *
 * One child process per bridge. Its stdout/stderr land in a ring buffer the UI
 * reads, an unexpected exit triggers a bounded restart, and readiness is an
 * HTTP probe rather than "the process is still alive" — a process that is up
 * but not serving would otherwise look healthy while the browser gets 502.
 *
 * Everything plugin-specific arrives as strategy functions:
 *   spawn()   -> { command, args, cwd, env } or an error to report
 *   health()  -> Promise<boolean>
 *   stop()    -> optional graceful shutdown before SIGTERM
 *
 * @module lwt-plugin-runtime/supervisor
 */

const http = require('node:http');
const { spawn } = require('node:child_process');

const API_VERSION = 1;

const DEFAULTS = {
  maxLogLines: 400,
  healthTimeoutMs: 1500,
  readyTimeoutMs: 60 * 1000,
  maxAutoRestarts: 3,
  restartBaseDelayMs: 1000,
  stopGraceMs: 5000
};

/**
 * Whether a child has terminated.
 *
 * `exitCode` stays null when a process is killed by signal, so both fields must
 * be consulted; testing `exitCode` alone made `stop()` wait out its full grace
 * period on every SIGTERM shutdown.
 */
function isSettled(child) {
  return !child || child.exitCode != null || child.signalCode != null;
}

/**
 * @param {object} opts
 * @param {{ spawn: () => { command: string, args: string[], cwd?: string, env?: object } | { error: string } }} opts.strategy
 * @param {() => Promise<boolean>} [opts.strategy.health]
 * @param {string} [opts.name]  Used in log lines.
 * @param {number} [opts.port]  Health probe target when strategy.health is absent.
 * @param {string} [opts.healthPath]
 * @param {number} [opts.maxLogLines]
 * @param {number} [opts.readyTimeoutMs]
 * @param {number} [opts.maxAutoRestarts]
 * @param {number} [opts.stopGraceMs]
 * @param {(line: string) => void} [opts.onLog]  Observer for each log line (e.g. to
 *   capture a one-time startup URL the child prints and rotates on every restart).
 */
function createSupervisor(opts) {
  const strategy = opts.strategy || {};
  if (typeof strategy.spawn !== 'function') {
    throw new TypeError('createSupervisor: strategy.spawn is required');
  }
  const name = opts.name || 'sidecar';
  const settings = { ...DEFAULTS, ...opts };
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : null;

  let child = null;
  let state = 'stopped';
  let lastError = null;
  let startedAt = null;
  let autoRestarts = 0;
  let stopping = false;
  let port = typeof opts.port === 'function' ? opts.port() : (opts.port || 0);
  const logs = [];
  let lifecycleChain = Promise.resolve();

  function enqueueLifecycle(fn) {
    const run = lifecycleChain.then(fn, fn);
    lifecycleChain = run.catch(() => {});
    return run;
  }

  function log(text) {
    const lines = String(text).split(/\r?\n/).filter((line) => line.length > 0);
    for (const line of lines) {
      const entry = `[${new Date().toISOString()}] ${line}`;
      logs.push(entry);
      if (onLog) {
        try { onLog(line); } catch { /* an observer must not break supervision */ }
      }
    }
    if (logs.length > settings.maxLogLines) logs.splice(0, logs.length - settings.maxLogLines);
  }

  function health() {
    if (typeof strategy.health === 'function') return Promise.resolve(strategy.health());
    if (!port) return Promise.resolve(false);
    const path = settings.healthPath || '/health';
    return new Promise((resolve) => {
      const req = http.get(
        { host: '127.0.0.1', port, path, timeout: settings.healthTimeoutMs },
        (res) => { res.resume(); resolve(res.statusCode === 200); }
      );
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    });
  }

  async function waitReady() {
    const deadline = Date.now() + settings.readyTimeoutMs;
    // Probe once immediately: a fast sidecar should not wait for the first tick.
    if (await health()) return true;
    while (Date.now() < deadline) {
      if (child && isSettled(child)) return false;
      await new Promise((r) => setTimeout(r, settings.pollIntervalMs || 500));
      if (await health()) return true;
    }
    return false;
  }

  function scheduleRestart(code) {
    lastError = `${name} exited with code ${code}`;
    if (autoRestarts >= settings.maxAutoRestarts) {
      log(`[error] auto-restart budget exhausted (${settings.maxAutoRestarts})`);
      return;
    }
    autoRestarts += 1;
    const delay = settings.restartBaseDelayMs * autoRestarts;
    log(`[warn] auto-restart ${autoRestarts}/${settings.maxAutoRestarts} in ${delay}ms`);
    const timer = setTimeout(() => {
      start().catch((err) => log(`[error] auto-restart failed: ${err.message}`));
    }, delay);
    timer.unref?.();
  }

  async function startInternal() {
    if (child && !isSettled(child)) {
      return { ok: true, alreadyRunning: true };
    }
    const spec = strategy.spawn();
    if (spec && spec.error) {
      state = 'missing';
      lastError = spec.error;
      return { ok: false, error: spec.error };
    }

    state = 'starting';
    lastError = null;
    stopping = false;
    if (spec.port) port = spec.port;

    log(`spawning ${name}`);
    let spawned;
    try {
      spawned = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      state = 'stopped';
      lastError = String(err && err.message);
      log(`[error] ${lastError}`);
      return { ok: false, error: lastError };
    }

    child = spawned;
    child.stdout.on('data', (chunk) => log(chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => log(chunk.toString('utf8')));
    child.on('error', (err) => {
      lastError = String(err && err.message);
      log(`[error] ${lastError}`);
    });
    child.on('exit', (code, signal) => {
      log(`${name} exited (code=${code}, signal=${signal || 'none'})`);
      if (child === spawned) child = null;
      state = 'stopped';
      startedAt = null;
      if (!stopping && code !== 0) scheduleRestart(code);
    });

    const ready = await waitReady();
    if (!ready) {
      state = 'unhealthy';
      lastError = `${name} did not become healthy in time`;
      return { ok: false, error: lastError };
    }

    state = 'running';
    startedAt = new Date().toISOString();
    autoRestarts = 0;
    log(`${name} healthy`);
    return { ok: true, pid: pid() };
  }

  async function stopInternal() {
    const target = child;
    if (!target || isSettled(target)) {
      state = 'stopped';
      return { ok: true, alreadyStopped: true };
    }
    stopping = true;
    if (typeof strategy.stop === 'function') {
      try { await strategy.stop(); } catch { /* best effort */ }
    }
    try { target.kill('SIGTERM'); } catch { /* already gone */ }
    const deadline = Date.now() + settings.stopGraceMs;
    // Hold the local reference: the exit handler nulls `child` the moment the
    // process dies, which would otherwise make this loop dereference null.
    while (Date.now() < deadline && !isSettled(target)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!isSettled(target)) {
      try { target.kill('SIGKILL'); } catch { /* already gone */ }
    }
    if (child === target) child = null;
    state = 'stopped';
    startedAt = null;
    log(`${name} stopped`);
    return { ok: true };
  }

  function start() {
    return enqueueLifecycle(startInternal);
  }

  function stop() {
    return enqueueLifecycle(stopInternal);
  }

  function restart() {
    return enqueueLifecycle(async () => {
      await stopInternal();
      autoRestarts = 0;
      return startInternal();
    });
  }

  function pid() {
    return child && !isSettled(child) ? child.pid : null;
  }

  function tail(lines = 60) {
    const count = Math.max(1, Math.min(settings.maxLogLines, Number(lines) || 60));
    return logs.slice(-count);
  }

  function currentPort() {
    return typeof opts.port === 'function' ? opts.port() : port;
  }

  function describe() {
    const effectivePort = currentPort() || port || null;
    return {
      state,
      pid: pid(),
      port: effectivePort,
      url: effectivePort ? `http://127.0.0.1:${effectivePort}` : null,
      startedAt,
      lastError,
      logTail: tail()
    };
  }

  return { API_VERSION, start, stop, restart, describe, log, tail, health, get state() { return state; }, get port() { return port; }, get pid() { return pid(); } };
}

module.exports = { API_VERSION, createSupervisor, DEFAULTS };
