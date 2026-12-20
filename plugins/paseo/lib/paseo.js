'use strict';

/**
 * Paseo daemon process supervisor.
 *
 * Launches `@getpaseo/cli` (`paseo daemon run`) in foreground inside the plugin
 * volume, keeps a bounded stdout/stderr ring buffer, probes `/api/health`, and
 * syncs managed settings into `$PASEO_HOME/config.json` via non-destructive
 * deep merge before every start.
 *
 * @module paseo/supervisor
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const runtime = require('./runtime');
const configStore = require('./config');
const { resolveLib } = require('./runtime-lib');
const {
  attachCmdcAuth,
  attachSharedAgentEnv,
  ensureGeminiSkillsLink,
  syncAgyAuth,
  syncSharedAgentState
} = resolveLib('cmdc-auth');

const MAX_LOG_LINES = 400;
const HEALTH_TIMEOUT_MS = 1500;
const READY_TIMEOUT_MS = 60 * 1000;
const MAX_AUTO_RESTARTS = 3;
const AGENTS_HUB_WAIT_TIMEOUT_MS = 5000;
const AGENTS_HUB_POLL_MS = 250;
const RECONCILE_DELAYS_MS = [8000, 30000];
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const PATH_CANDIDATES = ['/usr/local/sbin', '/usr/local/bin'];

function detectAgentsHubPort() {
  const raw = process.env.LWT_PORT_AGENTS_HUB || process.env.AGENTS_HUB_PORT || '18084';
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 && parsed < 65536 ? parsed : 18084;
}

function probeHttpHealth(port, pathName = '/health', timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: pathName, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function detectCloudcliVolume() {
  if (process.env.LWT_VOLUME_CLOUDCLI && fs.existsSync(process.env.LWT_VOLUME_CLOUDCLI)) {
    return process.env.LWT_VOLUME_CLOUDCLI;
  }
  const sibling = path.join(path.dirname(configStore.VOLUME_DIR), 'cloudcli');
  if (fs.existsSync(sibling)) return sibling;
  return null;
}

class PaseoSupervisor {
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
    this._reconcileTimers = [];
    this._reconcileInterval = null;
  }

  clearReconcileTimers() {
    for (const timer of this._reconcileTimers) clearTimeout(timer);
    this._reconcileTimers = [];
    if (this._reconcileInterval) {
      clearInterval(this._reconcileInterval);
      this._reconcileInterval = null;
    }
  }

  async waitForAgentsHub({ timeoutMs = AGENTS_HUB_WAIT_TIMEOUT_MS, pollMs = AGENTS_HUB_POLL_MS } = {}) {
    const port = detectAgentsHubPort();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.stopping) return false;
      if (await probeHttpHealth(port, '/health', Math.min(800, pollMs * 3))) {
        return true;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    this.log(`[warn] agents-hub not ready on 127.0.0.1:${port} after ${timeoutMs}ms; continuing with local sync`);
    return false;
  }

  reconcileSharedState(env) {
    if (typeof syncSharedAgentState !== 'function') return null;
    const operatorHome = process.env.HOME || '/root';
    const targetHome = (env && env.HOME) || runtime.pluginHome();
    const summary = syncSharedAgentState(targetHome, {
      operatorHome,
      claudeConfigDir: env && env.CLAUDE_CONFIG_DIR,
      codexHome: env && env.CODEX_HOME,
      opencodeConfigDir: env && env.OPENCODE_CONFIG_DIR,
      preferNewer: true,
      syncClaudeEnv: true
    });
    if (summary && summary.agyAuth && summary.agyAuth.synced && !summary.agyAuth.existing) {
      this.log('[sync] refreshed agy OAuth token into Paseo home');
    }
    if (summary && summary.claudeEnv && summary.claudeEnv.synced) {
      this.log('[sync] repaired managed claude env in CLAUDE_CONFIG_DIR/settings.json');
    }
    return summary;
  }

  scheduleReconcile(env) {
    this.clearReconcileTimers();
    for (const delay of RECONCILE_DELAYS_MS) {
      const timer = setTimeout(() => {
        if (!this.stopping) this.reconcileSharedState(env);
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      this._reconcileTimers.push(timer);
    }
    const interval = setInterval(() => {
      if (!this.stopping) this.reconcileSharedState(env);
    }, RECONCILE_INTERVAL_MS);
    if (typeof interval.unref === 'function') interval.unref();
    this._reconcileInterval = interval;
  }

  log(text) {
    const lines = String(text).split(/\r?\n/).filter((l) => l.length > 0);
    this.logs.push(...lines.map((l) => `[${new Date().toISOString()}] ${l}`));
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
  }

  get pid() {
    return this.child && this.child.exitCode == null ? this.child.pid : null;
  }

  url() {
    if (!this.port) return null;
    return `http://127.0.0.1:${this.port}`;
  }

  mcpEndpoint() {
    if (!this.port) return null;
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  publicUrl(host) {
    if (!this.port) return null;
    const effective = host || process.env.LWT_HOST_PUBLIC_IP || '127.0.0.1';
    return `http://${effective}:${this.port}`;
  }

  buildEnv(config) {
    const home = runtime.pluginHome();
    const pHome = runtime.paseoHome();
    configStore.ensureDir(home);
    configStore.ensureDir(pHome);
    configStore.ensureDir(config.workspacesRoot);
    configStore.ensureDir(config.worktreesRoot);

    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      PASEO_HOME: pHome,
      PASEO_WEB_UI_ENABLED: config.enableWebUi ? 'true' : 'false',
      NODE_ENV: 'production'
    };

    // Ensure managed Node and container agent shims (e.g. cloudcli's claude/codex)
    // are on PATH so Paseo discovers provider CLIs cleanly.
    const node = runtime.resolveNode();
    const userLocalBin = path.join(process.env.HOME || '/root', '.local', 'bin');
    const pathEntries = (env.PATH || '').split(path.delimiter).filter(Boolean);
    const prepend = [];
    for (const dir of [node.bin ? path.dirname(node.bin) : '', userLocalBin, ...PATH_CANDIDATES]) {
      if (dir && !pathEntries.includes(dir) && fs.existsSync(dir)) {
        prepend.push(dir);
      }
    }
    if (prepend.length > 0) {
      env.PATH = [...prepend, ...pathEntries].join(path.delimiter);
    }

    // Reuse cloudcli's persisted Claude/Codex/OpenCode config directories when
    // present and not explicitly overridden by extraEnv.
    const cloudcliVolume = detectCloudcliVolume();
    const preClaudeDir = env.CLAUDE_CONFIG_DIR;
    let sharedEnv = attachSharedAgentEnv(env, {
      operatorHome: process.env.HOME || '/root',
      cloudcliVolume
    });
    // PASEO-05 contract: an existing cloudcli .claude directory still wins even
    // when it carries no settings.json yet. Respect any value inherited from
    // process.env / explicit extraEnv before attachSharedAgentEnv ran.
    if (cloudcliVolume && !preClaudeDir && !sharedEnv.CLAUDE_CONFIG_DIR) {
      const claudeDir = path.join(cloudcliVolume, 'home', '.claude');
      if (fs.existsSync(claudeDir)) sharedEnv.CLAUDE_CONFIG_DIR = claudeDir;
    }

    for (const [key, value] of Object.entries(config.extraEnv || {})) {
      if (typeof value === 'string') sharedEnv[key] = value;
    }

    // Link the shared agent skills and sync operator agy OAuth token after
    // extraEnv merged so a rewritten HOME still stays aligned with operatorHome.
    const operatorHome = process.env.HOME || '/root';
    ensureGeminiSkillsLink(sharedEnv.HOME || home, { operatorHome });
    if (typeof syncAgyAuth === 'function') {
      syncAgyAuth(sharedEnv.HOME || home, { operatorHome, preferNewer: true });
    }

    const secrets = configStore.loadSecrets();
    if (secrets.paseoPassword) sharedEnv.PASEO_PASSWORD = secrets.paseoPassword;
    if (secrets.anthropicApiKey) sharedEnv.ANTHROPIC_API_KEY = secrets.anthropicApiKey;
    if (secrets.openaiApiKey) sharedEnv.OPENAI_API_KEY = secrets.openaiApiKey;

    return attachCmdcAuth(sharedEnv, pHome, { usageHome: home });
  }

  health() {
    return new Promise((resolve) => {
      if (!this.port) return resolve(false);
      const req = http.get(
        { host: '127.0.0.1', port: this.port, path: '/api/health', timeout: HEALTH_TIMEOUT_MS },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    });
  }

  async waitReady() {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.child && this.child.exitCode != null) return false;
      if (await this.health()) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  async start() {
    if (this.child && this.child.exitCode == null) {
      return { ok: true, alreadyRunning: true };
    }
    const config = this.getConfig();
    const entry = runtime.paseoEntry();
    if (!fs.existsSync(entry)) {
      this.state = 'missing';
      this.lastError = `Paseo is not installed (expected ${entry})`;
      return { ok: false, error: this.lastError };
    }

    this.state = 'starting';
    this.lastError = null;
    this.port = config.paseoPort;
    this.stopping = false;

    // Non-destructive merge into $PASEO_HOME/config.json before spawning.
    try {
      configStore.syncPaseoConfig(config, runtime.paseoHome());
    } catch (err) {
      this.log(`[warn] failed to sync paseo config.json: ${err && err.message}`);
    }

    // Wait briefly for sibling agents-hub to finish startup reconciliation so
    // Paseo inherits the latest active accounts and shared config after restart.
    await this.waitForAgentsHub();

    const env = this.buildEnv(config);
    const listenAddr = `${config.listenHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0'}:${this.port}`;
    this.log(`spawning Paseo daemon on ${listenAddr} (PASEO_HOME=${env.PASEO_HOME})`);

    const node = runtime.resolveNode();
    if (!node.managed) this.log(`[warn] using system Node.js ${node.version}; managed runtime not installed`);

    const child = spawn(node.bin, [entry, 'daemon', 'run'], {
      cwd: config.workspacesRoot || runtime.currentRoot(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;

    child.stdout.on('data', (chunk) => this.log(chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => this.log(chunk.toString('utf8')));
    child.on('error', (err) => {
      this.lastError = String(err && err.message);
      this.log(`[error] ${this.lastError}`);
    });
    child.on('exit', (code, signal) => {
      this.log(`Paseo daemon exited (code=${code}, signal=${signal || 'none'})`);
      if (this.child === child) this.child = null;
      this.state = 'stopped';
      this.startedAt = null;
      if (!this.stopping && code !== 0) {
        this.lastError = `Paseo daemon exited with code ${code}`;
        if (this.autoRestarts < MAX_AUTO_RESTARTS) {
          this.autoRestarts += 1;
          const delay = 1000 * this.autoRestarts;
          this.log(`[warn] auto-restart ${this.autoRestarts}/${MAX_AUTO_RESTARTS} in ${delay}ms`);
          setTimeout(() => {
            this.start().catch((err) => this.log(`[error] auto-restart failed: ${err.message}`));
          }, delay);
        }
      }
    });

    const ready = await this.waitReady();
    if (!ready) {
      this.state = 'unhealthy';
      this.lastError = 'Paseo daemon did not become healthy at /api/health in time';
      return { ok: false, error: this.lastError };
    }

    this.state = 'running';
    this.startedAt = new Date().toISOString();
    this.autoRestarts = 0;
    this.log(`Paseo daemon healthy at ${this.url()}`);
    this.scheduleReconcile(env);
    return { ok: true, url: this.url(), pid: this.pid };
  }

  async stop() {
    this.clearReconcileTimers();
    const child = this.child;
    if (!child || child.exitCode != null) {
      this.state = 'stopped';
      return { ok: true, alreadyStopped: true };
    }
    this.stopping = true;
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && child.exitCode == null) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (child.exitCode == null) {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
    }
    this.child = null;
    this.state = 'stopped';
    this.startedAt = null;
    this.log('Paseo daemon stopped');
    return { ok: true };
  }

  async restart() {
    await this.stop();
    this.autoRestarts = 0;
    return this.start();
  }

  /** Run `paseo daemon status --json` for structured diagnostics. */
  probeDaemonStatus() {
    const entry = runtime.paseoEntry();
    const node = runtime.resolveNode();
    if (!node.bin || !fs.existsSync(entry)) {
      return { ok: false, error: 'Paseo is not installed' };
    }
    const res = spawnSync(node.bin, [entry, 'daemon', 'status', '--json'], {
      env: { ...process.env, PASEO_HOME: runtime.paseoHome() },
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });
    if (res.status !== 0) {
      return { ok: false, error: (res.stderr || res.stdout || '').trim() || `exit ${res.status}` };
    }
    try {
      return { ok: true, status: JSON.parse(res.stdout) };
    } catch {
      return { ok: true, raw: (res.stdout || '').trim() };
    }
  }

  describe() {
    return {
      state: this.state,
      pid: this.pid,
      port: this.port,
      url: this.url(),
      publicUrl: this.publicUrl(process.env.LWT_HOST_PUBLIC_IP || ''),
      mcpEndpoint: this.mcpEndpoint(),
      paseoHome: runtime.paseoHome(),
      startedAt: this.startedAt,
      lastError: this.lastError,
      logTail: this.logs.slice(-80)
    };
  }
}

module.exports = { PaseoSupervisor, detectCloudcliVolume };
