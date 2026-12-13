'use strict';

/**
 * Job runner and installer for the CloudCLI bridge.
 *
 * Installation cannot be a synchronous custom action: the platform wraps plugin
 * actions in a 30 second resilience timeout, while a cold `npm install` takes
 * 1-2 minutes (and longer without a working binary mirror). So every long task
 * runs here in the background and the UI polls `install/status`.
 *
 * Steps, each reported with a percentage and the last log lines:
 *   download  obtain the CloudCLI tarball through npm
 *   patch     swap node-pty to its musl prebuild
 *   verify    require the native modules and spawn a real PTY
 *   switch    flip `current` to the new version tree
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ensureDir, readJson, writeJsonAtomic } = require('./config');
const runtime = require('./runtime');
const agents = require('./agents');

const JOBS_PATH = path.join(runtime.RUNTIME_DIR, 'jobs.json');
const MAX_LOG_LINES = 200;
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

/** Run a command, streaming output into the job log, resolving with the exit code. */
function run(command, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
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

    if (options.timeoutMs) {
      const timer = setTimeout(() => {
        options.onLog(`[timeout] ${command} exceeded ${options.timeoutMs}ms, terminating`);
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, options.timeoutMs);
      timer.unref?.();
      child.on('close', () => clearTimeout(timer));
    }
  });
}

class JobRegistry {
  constructor() {
    this.jobs = readJson(JOBS_PATH, {});
    this.active = null;
    // A job logged as running but with no process behind it (bridge restart) is
    // stale; mark it interrupted so the UI does not poll forever.
    for (const [id, job] of Object.entries(this.jobs)) {
      if (job.state === 'running' || job.state === 'queued') {
        this.jobs[id] = { ...job, state: 'interrupted', error: 'bridge restarted during install', finishedAt: new Date().toISOString() };
      }
    }
    this.persist();
  }

  persist() {
    writeJsonAtomic(JOBS_PATH, this.jobs, 0o644);
  }

  get(id) {
    return this.jobs[id] || null;
  }

  latest() {
    const ids = Object.keys(this.jobs);
    return ids.length ? this.jobs[ids[ids.length - 1]] : null;
  }

  create(kind) {
    const id = `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const job = {
      id,
      kind,
      state: 'queued',
      step: 'queued',
      percent: 0,
      message: null,
      error: null,
      log: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null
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

  log(id, text) {
    const job = this.jobs[id];
    if (!job) return;
    const lines = String(text).split(/\r?\n/).filter((l) => l.length > 0);
    job.log.push(...lines);
    if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
  }
}

function npmEnv(config) {
  const node = runtime.resolveNode();
  const volume = process.env.CLOUDCLI_VOLUME_DIR || runtime.RUNTIME_DIR;
  return {
    ...process.env,
    PATH: `${path.dirname(node.bin)}:${process.env.PATH || ''}`,
    HOME: path.join(volume, 'home'),
    npm_config_registry: config.npmRegistry,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_progress: 'false',
    // GitHub is unreachable from the deployment host, so native prebuilds must
    // come from the mirror configured in the plugin settings.
    npm_config_better_sqlite3_binary_host_mirror: config.binaryMirrors['better-sqlite3'],
    npm_config_node_pty_binary_host_mirror: config.binaryMirrors['node-pty'],
    npm_config_prebuild_install_cache: path.join(runtime.RUNTIME_DIR, 'prebuild-cache'),
    npm_node_execpath: node.bin
  };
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

/**
 * Download and unpack the musl `pty.node` used to replace node-pty's glibc
 * prebuild. The fork ships both, and its musl binary loses nothing we need;
 * `node scripts/prebuild.js` in node-pty never looks for a musl variant.
 *
 * Non-Linux hosts (development on Windows) keep node-pty's own prebuild.
 */
async function fetchMuslPty(registry, jobId, config) {
  if (process.platform !== 'linux') return null;

  const cacheDir = path.join(runtime.RUNTIME_DIR, 'pty-musl');
  ensureDir(cacheDir);
  const done = path.join(cacheDir, 'pty.node');
  if (fs.existsSync(done)) return done;

  const pkg = '@homebridge/node-pty-prebuilt-multiarch@0.15.0';
  const pack = await invokeNpm(registry, jobId, config, ['pack', pkg, '--silent'], cacheDir);
  if (pack.code !== 0) throw new Error('failed to download the musl PTY prebuild');
  const tgz = fs.readdirSync(cacheDir).find((f) => f.endsWith('.tgz'));
  if (!tgz) throw new Error('musl PTY prebuild archive missing');
  const tar = await run('tar', ['-xzf', path.join(cacheDir, tgz), '-C', cacheDir], {
    cwd: cacheDir, env: process.env, onLog: (t) => registry.log(jobId, t)
  });
  if (tar.code !== 0) throw new Error('failed to extract the musl PTY prebuild');

  const candidates = [
    path.join(cacheDir, 'package', 'prebuilds', 'linux-musl-x64', 'pty.node'),
    path.join(cacheDir, 'package', 'prebuilds', 'linux-musl-arm64', 'pty.node')
  ];
  const source = candidates.find((p) => fs.existsSync(p));
  if (!source) throw new Error('musl PTY prebuild not present in the archive');
  fs.copyFileSync(source, done);
  return done;
}

/** require() the native modules and spawn a PTY in a throwaway process. */
async function verifyInstall(registry, jobId, versionRoot) {
  const shell = process.platform === 'win32'
    ? { bin: 'cmd.exe', args: ['/c', 'echo PTY_OK'] }
    : { bin: '/bin/sh', args: ['-lc', 'echo PTY_OK'] };
  const probe = path.join(versionRoot, '.verify-probe.js');
  fs.writeFileSync(probe, [
    "const pty = require('node-pty');",
    "require('better-sqlite3');",
    "require('bcrypt');",
    `const p = pty.spawn(${JSON.stringify(shell.bin)}, ${JSON.stringify(shell.args)}, { name: 'xterm-color', cols: 80, rows: 24 });`,
    "let out = '';",
    "p.onData((d) => { out += d; });",
    "setTimeout(() => { p.kill(); console.log(out.includes('PTY_OK') ? 'PROBE_OK' : 'PROBE_NO_OUTPUT'); }, 1500);"
  ].join('\n'), 'utf8');

  const node = runtime.resolveNode();
  const result = await run(node.bin, [probe], {
    cwd: versionRoot,
    env: { ...process.env, PATH: `${path.dirname(node.bin)}:${process.env.PATH || ''}` },
    timeoutMs: 60 * 1000,
    onLog: (text) => registry.log(jobId, text)
  });
  try { fs.unlinkSync(probe); } catch { /* best effort */ }
  if (result.code !== 0) throw new Error('native module verification failed');
}

async function installCloudcli(registry, jobId) {
  const { loadConfig } = require('./config');
  const config = loadConfig();
  const version = config.cloudcliVersion;
  const versionRoot = runtime.versionsRoot(version);

  registry.update(jobId, { state: 'running', step: 'prepare', percent: 5 });
  ensureDir(runtime.VERSIONS_DIR);
  fs.rmSync(versionRoot, { recursive: true, force: true });
  ensureDir(versionRoot);
  const node = runtime.resolveNode();
  registry.log(jobId, `installing @cloudcli-ai/cloudcli@${version} with Node.js ${node.version} (${node.managed ? 'managed' : 'system'})`);
  writeJsonAtomic(path.join(versionRoot, 'package.json'), {
    name: 'cloudcli-runtime',
    private: true,
    version: '0.0.0'
  }, 0o644);

  registry.update(jobId, { step: 'npm install', percent: 15 });
  const install = await invokeNpm(
    registry, jobId, config,
    ['install', `@cloudcli-ai/cloudcli@${version}`, '--omit=dev', '--no-audit', '--no-fund', '--loglevel=warn'],
    versionRoot
  );
  if (install.code !== 0) throw new Error(`npm install failed with exit code ${install.code}`);

  registry.update(jobId, { step: 'patch native modules', percent: 75 });
  const muslPty = await fetchMuslPty(registry, jobId, config);
  if (muslPty && !runtime.replacePtyBinary(versionRoot, muslPty)) {
    registry.log(jobId, '[warn] node-pty prebuild directory not found; PTY may fail on musl');
  } else if (!muslPty) {
    registry.log(jobId, 'skipping musl PTY patch (not a Linux host)');
  }

  registry.update(jobId, { step: 'verify', percent: 85 });
  await verifyInstall(registry, jobId, versionRoot);

  // Agent verification runs after the rest of the tree is in place, because a
  // repair reinstalls only the agent platform packages.
  registry.update(jobId, { step: 'verify agents', percent: 88 });
  const agentReport = verifyAndRepairAgents(registry, jobId, versionRoot, function (args) {
    // invokeNpm is async; repair needs a synchronous exit code, so run the same
    // managed npm through a blocking spawn.
    const node = runtime.resolveNode();
    const npm = runtime.resolveNpm(node);
    const command = npm.kind === 'cli' ? node.bin : npm.path;
    const argv = npm.kind === 'cli' ? [npm.path, ...args] : args;
    const result = spawnSync(command, argv, {
      cwd: versionRoot,
      env: npmEnv(config),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: INSTALL_TIMEOUT_MS
    });
    const text = `${result.stdout || ''}${result.stderr || ''}`;
    for (const line of String(text).split(/\r?\n/)) {
      if (line.trim()) registry.log(jobId, line);
    }
    return result.status == null ? -1 : result.status;
  });

  registry.update(jobId, { step: 'activate', percent: 95 });
  runtime.activateVersion(version);
  const pruned = runtime.pruneVersions(version);

  // Publish on PATH only after activation: the symlink target must resolve.
  let pathPublish = { shimDir: null, linked: [], skipped: [] };
  if (config.exposeAgentsOnPath) {
    pathPublish = publishAgents(config, registry, jobId);
  }

  registry.update(jobId, {
    state: 'succeeded',
    step: 'done',
    percent: 100,
    finishedAt: new Date().toISOString(),
    result: { version, prunedVersions: pruned, agents: agentReport, path: pathPublish }
  });
  registry.log(jobId, `cloudcli ${version} installed and activated`);
}

/** Verify bundled agents and repair any truncated binary. */
function verifyAndRepairAgents(registry, jobId, versionRoot, runNpmSync) {
  const log = (text) => registry.log(jobId, text);
  const before = agents.verify(versionRoot, log);
  if (!before.some((a) => a.state === 'broken')) return before;
  const outcome = agents.repair(versionRoot, runNpmSync, log);
  if (outcome.repaired.length) log(`[agents] repaired: ${outcome.repaired.join(', ')}`);
  if (outcome.stillBroken.length) log(`[agents] still broken after repair: ${outcome.stillBroken.join(', ')}`);
  return agents.verify(versionRoot, log);
}

/** Publish working agents on PATH (self-healing on every install/start). */
function publishAgents(config, registry, jobId) {
  const node = runtime.resolveNode();
  const result = agents.publishToPath({
    root: runtime.currentVersionRoot(),
    shimDir: config.agentShimDir,
    nodeBin: node.bin,
    log: (text) => registry?.log?.(jobId, text)
  });
  return result;
}

module.exports = {
  JobRegistry,
  installCloudcli,
  npmEnv,
  publishAgents
};
