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
const { ensureDir, readJson, writeJsonAtomic } = require('./config');
const runtime = require('./runtime');
const agents = require('./agents');
const { resolveLib } = require('./runtime-lib');

const jobsLib = resolveLib('jobs');

const JOBS_PATH = path.join(runtime.RUNTIME_DIR, 'jobs.json');
const MAX_LOG_LINES = 200;
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

/** Shared child-process runner; see plugins/_runtime/lib/jobs.js. */
const run = jobsLib.run;

/**
 * Thin adapter over the shared job registry.
 *
 * The bridge treats `active` as a mutable field (set to a job id while an
 * install runs) and expects `latest()` to return the most recently created job
 * rather than the newest by timestamp. Both quirks are this plugin's contract,
 * so they live here instead of leaking into the shared library.
 */
class JobRegistry {
  constructor() {
    this._inner = jobsLib.createJobRegistry({ jobsPath: JOBS_PATH, maxLogLines: MAX_LOG_LINES });
    this.active = null;
    // Direct view for the bridge's `jobs.jobs[id]` reads. The shared registry
    // already reconciled stale running entries before this file was read.
    this.jobs = readJson(JOBS_PATH, {});
  }

  persist() {
    this._inner.persist();
  }

  get(id) {
    return this._inner.get(id);
  }

  /** Most recently *created* job, matching the previous in-memory semantics. */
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

  log(id, text) {
    this._inner.log(id, text);
  }
}

function npmEnv(config) {
  const node = runtime.resolveNode();
  const volume = process.env.CLOUDCLI_VOLUME_DIR || runtime.RUNTIME_DIR;
  return jobsLib.npmEnv({
    registry: config.npmRegistry,
    mirrors: {
      // GitHub is unreachable from the deployment host, so native prebuilds must
      // come from the mirror configured in the plugin settings.
      npm_config_better_sqlite3_binary_host_mirror: config.binaryMirrors['better-sqlite3'],
      npm_config_node_pty_binary_host_mirror: config.binaryMirrors['node-pty'],
      npm_config_prebuild_install_cache: path.join(runtime.RUNTIME_DIR, 'prebuild-cache')
    },
    extraEnv: {
      PATH: `${path.dirname(node.bin)}:${process.env.PATH || ''}`,
      HOME: path.join(volume, 'home'),
      npm_node_execpath: node.bin
    }
  });
}

/**
 * Async managed-npm invocation shared by the installer and repair paths.
 * Streams output through `onLog` without blocking the event loop.
 */
async function runNpm(config, args, cwd, onLog) {
  const node = runtime.resolveNode();
  const npm = runtime.resolveNpm(node);
  const command = npm.kind === 'cli' ? node.bin : npm.path;
  const commandArgs = npm.kind === 'cli' ? [npm.path, ...args] : args;
  return run(command, commandArgs, {
    cwd,
    env: npmEnv(config),
    timeoutMs: INSTALL_TIMEOUT_MS,
    onLog: typeof onLog === 'function' ? onLog : () => {}
  });
}

async function invokeNpm(registry, jobId, config, args, cwd) {
  return runNpm(config, args, cwd, (text) => registry.log(jobId, text));
}

/**
 * Download and unpack the musl `pty.node` used to replace node-pty's glibc
 * prebuild. The fork ships both, and its musl binary loses nothing we need;
 * `node scripts/prebuild.js` in node-pty never looks for a musl variant.
 *
 * Non-Linux hosts (development on Windows) keep node-pty's own prebuild.
 */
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

async function installCloudcli(registry, jobId, options = {}) {
  const { loadConfig } = require('./config');
  const versionsLib = resolveLib('versions');
  const config = loadConfig();
  const requested = String((options && options.version) || config.cloudcliVersion || 'latest').trim() || 'latest';
  const versionSource = versionsLib.createNpmVersionSource({
    packageName: '@cloudcli-ai/cloudcli',
    getRegistry: () => config.npmRegistry || 'https://registry.npmmirror.com'
  });
  registry.update(jobId, { state: 'running', step: 'resolve', percent: 3 });
  const resolved = await versionsLib.resolveRequestedVersion(requested, versionSource);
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
    registry.log(jobId, 'skipping musl PTY patch (non-musl host)');
  }

  registry.update(jobId, { step: 'verify', percent: 85 });
  await verifyInstall(registry, jobId, versionRoot);

  // Agent verification runs after the rest of the tree is in place, because a
  // repair reinstalls only the agent platform packages.
  registry.update(jobId, { step: 'verify agents', percent: 88 });
  const agentReport = await verifyAndRepairAgents(registry, jobId, versionRoot, config);

  registry.update(jobId, { step: 'activate', percent: 95 });
  runtime.activateVersion(version);
  const pruned = runtime.pruneVersions(version, 3);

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
async function verifyAndRepairAgents(registry, jobId, versionRoot, config) {
  const log = (text) => registry.log(jobId, text);
  const before = agents.verify(versionRoot, log);
  if (!before.some((a) => a.state === 'broken')) return before;
  const outcome = await agents.repairAsync(
    versionRoot,
    (args) => invokeNpm(registry, jobId, config, args, versionRoot),
    log
  );
  if (outcome.repaired.length) log(`[agents] repaired: ${outcome.repaired.join(', ')}`);
  if (outcome.stillBroken.length) log(`[agents] still broken after repair: ${outcome.stillBroken.join(', ')}`);
  return agents.verify(versionRoot, log);
}

/** Publish working agents into CloudCLI's private bin dir (self-healing on every install/start). */
function publishAgents(config, registry, jobId) {
  const node = runtime.resolveNode();
  const result = agents.publishToPath({
    root: runtime.currentVersionRoot(),
    nodeBin: node.bin,
    // Shims run from processes CloudCLI spawns, whose HOME is the volume; hand
    // them the persisted agent configuration so a direct `claude` / `codex`
    // invocation inherits the credentials and settings stored there.
    configHome: runtime.cloudcliHome(),
    log: (text) => registry?.log?.(jobId, text)
  });
  return result;
}

module.exports = {
  JobRegistry,
  installCloudcli,
  npmEnv,
  runNpm,
  publishAgents
};
