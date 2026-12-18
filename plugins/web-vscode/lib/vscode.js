'use strict';

/**
 * coderaft process supervisor.
 *
 * One long-lived child per bridge instance. Its stdout/stderr land in a ring
 * buffer that the UI reads, and an unexpected exit triggers a bounded restart
 * so a crashed IDE does not require a manual plugin restart.
 *
 * Everything the IDE persists (user settings, extensions, workspace trust)
 * lives in the plugin data volume, never in the code directory.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const runtime = require('./runtime');
const { ensureDir, VOLUME_DIR } = require('./config');
const { resolveClaudeEnv, applyClaudeEnv, describeClaudeEnv } = require('./claude-env');
const { resolveLib } = require('./runtime-lib');
const { attachCmdcAuth, attachSharedAgentEnv, ensureGeminiSkillsLink } = resolveLib('cmdc-auth');

function detectCloudcliVolume() {
  const explicit = process.env.LWT_VOLUME_CLOUDCLI;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const sibling = path.join(path.dirname(process.env.WEBVSCODE_VOLUME_DIR || VOLUME_DIR), 'cloudcli');
  if (fs.existsSync(sibling)) return sibling;
  return null;
}

const MAX_LOG_LINES = 400;
const HEALTH_TIMEOUT_MS = 1500;
const READY_TIMEOUT_MS = 60 * 1000;
const MAX_AUTO_RESTARTS = 3;
const STOP_GRACE_MS = 8000;

/**
 * Directories that hold the container toolchains.
 *
 * The development image (Alpine/musl) resolves node from /usr/bin. The
 * prodfordev image (Ubuntu/glibc) bind-mounts the host /usr/local/bin over the
 * container's own, so the node and go symlinks live in /usr/bin while the real
 * trees stay in /opt/node/bin and /usr/local/go/bin; .NET is unpacked at
 * /usr/share/dotnet. Listing the real trees keeps node, go and dotnet
 * resolvable even when that mount hides /usr/local/bin or the inherited PATH
 * dropped /usr/bin.
 */
const TOOLCHAIN_BINS = ['/opt/node/bin', '/usr/local/go/bin', '/usr/share/dotnet'];

class VscodeSupervisor {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.child = null;
    this.state = 'stopped';
    this.port = 0;
    this.lastError = null;
    this.startedAt = null;
    this.autoRestarts = 0;
    this.logs = [];
    this.stopping = false;
  }

  log(text) {
    const lines = String(text).split(/\r?\n/).filter((line) => line.length > 0);
    this.logs.push(...lines.map((line) => `[${new Date().toISOString()}] ${line}`));
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
  }

  get pid() {
    return this.child && this.child.exitCode == null ? this.child.pid : null;
  }

  /** Loopback URL for the bridge's own health checks. */
  url() {
    if (!this.port) return null;
    return `http://127.0.0.1:${this.port}`;
  }

  /**
   * URL a browser can use. coderaft binds all interfaces when the container
   * publishes its port, so the host has to come from the platform-provided
   * public address rather than loopback.
   */
  publicUrl(host) {
    if (!this.port) return null;
    const effective = host || process.env.LWT_HOST_PUBLIC_IP || '127.0.0.1';
    return `http://${effective}:${this.port}`;
  }

  tail(lines = 80) {
    const count = Math.max(1, Math.min(MAX_LOG_LINES, Number(lines) || 80));
    return this.logs.slice(-count);
  }

  /** coderaft CLI path for the active version tree, or null. */
  resolveCli() {
    const modulesDir = runtime.currentModulesDir();
    if (!modulesDir) return null;
    const cli = path.join(modulesDir, 'node_modules', 'coderaft', 'dist', 'cli.mjs');
    return fs.existsSync(cli) ? cli : null;
  }

  buildArgs(config) {
    const args = [
      '--host', config.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0',
      '--port', String(config.vscodePort),
      '--default-folder', config.workspacesRoot,
      '--server-data-dir', path.join(runtime.RUNTIME_DIR, '..', 'server-data'),
      '--user-data-dir', path.join(runtime.RUNTIME_DIR, '..', 'user-data'),
      '--extensions-dir', path.join(runtime.RUNTIME_DIR, '..', 'extensions'),
      '--disable-telemetry',
      '--disable-update-check',
      // The console and the platform session are the auth boundary; a URL token
      // would be recorded in bridge logs and browser history.
      '--without-connection-token'
    ];
    if (Array.isArray(config.extraArgs)) {
      for (const extra of config.extraArgs) args.push(String(extra));
    }
    return args;
  }

  buildEnv() {
    const home = path.join(runtime.RUNTIME_DIR, '..', 'home');
    ensureDir(home);
    // The IDE inherits a HOME that is not /root, so neither /root/.bashrc nor
    // /root/.profile is read by the terminal and the agents published there
    // (claude, codex) would be missing from PATH. Agent bins and container
    // toolchain trees lead PATH; every inherited entry is then kept, so /usr/bin
    // survives a host bind mount over /usr/local/bin and no PATH is dropped.
    const agentBins = [
      path.join(home, '.local', 'bin'),
      '/root/.local/bin',
      ...TOOLCHAIN_BINS,
      '/usr/bin',
      '/usr/local/sbin',
      '/usr/local/bin'
    ];
    const inherited = (process.env.PATH || '').split(':').filter((dir) => dir.length > 0);
    const fallback = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
    const pathParts = [];
    for (const dir of [...agentBins, ...(inherited.length > 0 ? inherited : fallback)]) {
      if (!pathParts.includes(dir)) pathParts.push(dir);
    }
    return {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      PATH: pathParts.join(':'),
      // Keep coderaft's extracted tree inside the plugin volume so a container
      // restart does not re-extract ~200MB into /tmp.
      TMPDIR: path.join(runtime.RUNTIME_DIR, '..', 'tmp')
    };
  }

  /**
   * Resolve the Claude Code env block and merge it into the IDE environment.
   *
   * The IDE's HOME lives in the plugin volume, so claude cannot find the
   * operator's settings.json and would fall back to the unreachable public
   * endpoint. Forwarding the env block keeps one source of truth and never
   * copies the token into another file.
   *
   * Returns the env unchanged when injection is disabled or no source resolves;
   * the log line names variables, never values.
   */
  applyClaudeEnv(env, config) {
    if (!config || config.injectClaudeEnv === false) return env;
    let resolved = null;
    try {
      resolved = resolveClaudeEnv({
        explicit: config.claudeConfigSource,
        volumeDir: process.env.WEBVSCODE_VOLUME_DIR || VOLUME_DIR
      });
    } catch (err) {
      this.log(`claude env: lookup failed (${err && err.message ? err.message : err})`);
      return env;
    }
    if (!resolved) {
      this.log('claude env: no usable settings.json found; leaving environment unchanged');
      return env;
    }
    const { env: merged, applied, preserved } = applyClaudeEnv(env, resolved.env);
    this.log(`claude env: source=${resolved.path} ${describeClaudeEnv(applied, preserved)}`);
    return merged;
  }

  attachAgentEnv(env, config) {
    const home = path.join(runtime.RUNTIME_DIR, '..', 'home');
    const operatorHome = process.env.HOME || '/root';
    const shared = attachSharedAgentEnv(env, {
      operatorHome,
      cloudcliVolume: detectCloudcliVolume(),
      explicitClaudeSource: config && config.claudeConfigSource
    });
    ensureGeminiSkillsLink(shared.HOME || home, { operatorHome });
    return attachCmdcAuth(shared, path.join(runtime.RUNTIME_DIR, '..'), { usageHome: home });
  }

  /**
   * Write a small rc block into the IDE's HOME so interactive shells started
   * from the terminal also see the agent bins, even when the IDE launches them
   * through a login shell that resets PATH. Idempotent and bounded.
   */
  ensureHomeAgentPath() {
    const home = path.join(runtime.RUNTIME_DIR, '..', 'home');
    ensureDir(home);
    const startMarker = '# >>> web-vscode: agent bins >>>';
    const endMarker = '# <<< web-vscode: agent bins <<<';
    const dirs = [
      path.resolve(runtime.RUNTIME_DIR, '..', 'agenthub-cmdc-bin'),
      '"$HOME/.local/bin"',
      '/root/.local/bin',
      ...TOOLCHAIN_BINS,
      '/usr/bin',
      '/usr/local/sbin',
      '/usr/local/bin'
    ];
    const block = [
      startMarker,
      `for d in ${dirs.join(' ')}; do`,
      '  case ":$PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PATH="$d:$PATH" ;; esac',
      'done',
      'export PATH',
      endMarker
    ].join('\n') + '\n';

    for (const name of ['.bashrc', '.profile']) {
      const file = path.join(home, name);
      let current = '';
      try { current = fs.readFileSync(file, 'utf8'); } catch { /* not created yet */ }
      const from = current.indexOf(startMarker);
      const to = from === -1 ? -1 : current.indexOf(endMarker, from);
      const tail = to === -1 ? '' : current.slice(to + endMarker.length).replace(/^\r?\n/, '');
      const next = from === -1 || to === -1
        ? current + (current && !current.endsWith('\n') ? '\n' : '') + block
        : current.slice(0, from) + block + tail;
      if (next === current) continue;
      try {
        fs.writeFileSync(file, next, 'utf8');
      } catch (err) {
        this.log(`could not update ${file}: ${err && err.message ? err.message : err}`);
      }
    }
  }

  /**
   * Remove lock files left by an abrupt termination.
   *
   * VS Code's extension host takes an exclusive lock in each workspace storage
   * folder. A SIGKILL (or a container restart) leaves it behind, and the next
   * start fails with `EEXIST ... vscode.lock` until it is deleted. Only remove
   * locks while no coderaft process of ours is running, so a live instance is
   * never disturbed.
   */
  clearStaleLocks() {
    if (this.pid) return 0;
    const userDataDir = path.join(runtime.RUNTIME_DIR, '..', 'user-data');
    const workspaceStorage = path.join(userDataDir, 'User', 'workspaceStorage');
    let removed = 0;
    let entries;
    try {
      entries = fs.readdirSync(workspaceStorage, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lock = path.join(workspaceStorage, entry.name, 'vscode.lock');
      try {
        fs.rmSync(lock, { force: true });
        removed += 1;
      } catch { /* another process owns it */ }
    }
    if (removed > 0) this.log(`cleared ${removed} stale vscode.lock file(s)`);
    return removed;
  }

  async probeHealth() {
    const url = this.url();
    if (!url) return false;
    return new Promise((resolve) => {
      const req = http.get(`${url}/healthz`, { timeout: HEALTH_TIMEOUT_MS }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    });
  }

  async waitReady(deadlineMs) {
    const started = Date.now();
    while (Date.now() - started < deadlineMs) {
      if (await this.probeHealth()) return true;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return false;
  }

  async start() {
    if (this.state === 'running' || this.state === 'starting') return this.snapshot();
    const config = this.getConfig();
    const cli = this.resolveCli();
    const node = runtime.resolveNode();

    if (!cli) {
      this.state = 'stopped';
      this.lastError = 'coderaft is not installed';
      return this.snapshot();
    }
    if (!node.bin) {
      this.state = 'stopped';
      this.lastError = 'no Node.js runtime available';
      return this.snapshot();
    }

    ensureDir(config.workspacesRoot);
    ensureDir(path.join(runtime.RUNTIME_DIR, '..', 'tmp'));
    this.ensureHomeAgentPath();
    this.clearStaleLocks();

    this.state = 'starting';
    this.lastError = null;
    this.port = config.vscodePort;
    this.stopping = false;

    const args = [cli, ...this.buildArgs(config)];
    const childEnv = this.applyClaudeEnv(this.buildEnv(), config);
    const agentEnv = this.attachAgentEnv(childEnv, config);
    let child;
    try {
      child = spawn(node.bin, args, {
        cwd: config.workspacesRoot,
        env: agentEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      this.state = 'stopped';
      this.lastError = String(err && err.message ? err.message : err);
      return this.snapshot();
    }

    this.child = child;
    this.log(`started pid=${child.pid} port=${this.port}`);

    child.stdout.on('data', (chunk) => this.log(chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => this.log(chunk.toString('utf8')));
    child.on('error', (err) => {
      this.lastError = String(err && err.message ? err.message : err);
      this.log(`process error: ${this.lastError}`);
    });
    child.on('close', (code, signal) => {
      this.log(`exited code=${code} signal=${signal || 'none'}`);
      this.child = null;
      if (this.stopping) {
        this.state = 'stopped';
        return;
      }
      if (this.state === 'running' || this.state === 'starting' || this.state === 'degraded') {
        this.scheduleRestart();
      }
    });

    const ready = await this.waitReady(READY_TIMEOUT_MS);
    if (ready) {
      this.state = 'running';
      this.startedAt = new Date().toISOString();
      this.autoRestarts = 0;
      this.log('healthy');
    } else {
      this.state = 'degraded';
      this.lastError = 'health check did not pass within the readiness window';
      this.log(this.lastError);
    }
    return this.snapshot();
  }

  scheduleRestart() {
    if (this.autoRestarts >= MAX_AUTO_RESTARTS) {
      this.state = 'backoff';
      this.lastError = `crashed ${this.autoRestarts} times; automatic restart disabled`;
      this.log(this.lastError);
      return;
    }
    this.autoRestarts += 1;
    this.state = 'restarting';
    const delay = Math.min(1000 * 2 ** (this.autoRestarts - 1), 8000);
    this.log(`restarting in ${delay}ms (attempt ${this.autoRestarts}/${MAX_AUTO_RESTARTS})`);
    const timer = setTimeout(() => {
      if (this.state === 'restarting') this.start();
    }, delay);
    timer.unref?.();
  }

  async stop() {
    const child = this.child;
    if (!child) {
      this.state = 'stopped';
      return this.snapshot();
    }
    this.stopping = true;
    this.log('stopping');
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(); } };
      child.once('close', finish);
      try { child.kill('SIGTERM'); } catch { finish(); }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        finish();
      }, STOP_GRACE_MS);
      timer.unref?.();
    });
    this.child = null;
    this.state = 'stopped';
    this.log('stopped');
    return this.snapshot();
  }

  async restart() {
    await this.stop();
    this.autoRestarts = 0;
    return this.start();
  }

  snapshot() {
    return {
      state: this.state,
      pid: this.pid,
      port: this.port,
      url: this.publicUrl(),
      startedAt: this.startedAt,
      lastError: this.lastError,
      autoRestarts: this.autoRestarts,
      cli: this.resolveCli()
    };
  }
}

module.exports = { VscodeSupervisor };
