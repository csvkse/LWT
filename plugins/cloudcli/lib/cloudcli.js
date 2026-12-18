'use strict';

/**
 * CloudCLI process supervisor.
 *
 * One long-lived child per bridge instance. Its stdout/stderr land in a ring
 * buffer that the UI reads, and an unexpected exit triggers a bounded restart
 * so a crashed CloudCLI does not require a manual plugin restart.
 *
 * Everything CloudCLI persists (auth DB, sessions, uploads, provider
 * credentials) lives in the plugin data volume, never in the code directory.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const runtime = require('./runtime');
const { ensureDir } = require('./config');
const { resolveLib } = require('./runtime-lib');
const { attachCmdcAuth, ensureClaudeStateLink, ensureGeminiSkillsLink, syncAgyAuth } = resolveLib('cmdc-auth');

const MAX_LOG_LINES = 400;
const HEALTH_TIMEOUT_MS = 1500;
const READY_TIMEOUT_MS = 60 * 1000;
const MAX_AUTO_RESTARTS = 3;

class CloudcliSupervisor {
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

  /**
   * URL a browser can use. CloudCLI binds all interfaces when the container
   * publishes its port, so the host has to come from the platform-provided
   * public address rather than loopback.
   */
  publicUrl(host) {
    if (!this.port) return null;
    const effective = host || process.env.LWT_HOST_PUBLIC_IP || '127.0.0.1';
    return `http://${effective}:${this.port}`;
  }

  /**
   * Environment handed to CloudCLI. Provider credentials are read from the
   * volume-scoped config directories, so they survive restarts and upgrades,
   * and never appear in plugin.json or the bridge config.
   */
  buildEnv(config) {
    const home = path.join(process.env.CLOUDCLI_VOLUME_DIR || runtime.RUNTIME_DIR, 'home');
    ensureDir(home);
    ensureDir(config.claudeConfigDir);
    ensureClaudeStateLink(config.claudeConfigDir, process.env.HOME || '/root');
    ensureDir(config.codexHome);
    ensureDir(config.opencodeConfigDir);
    ensureDir(config.workspacesRoot);

    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      SERVER_PORT: String(config.cloudcliPort),
      HOST: config.listenHost === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
      DATABASE_PATH: path.join(home, '.cloudcli', 'auth.db'),
      WORKSPACES_ROOT: config.workspacesRoot,
      CLAUDE_CONFIG_DIR: config.claudeConfigDir,
      CODEX_HOME: config.codexHome,
      OPENCODE_CONFIG_DIR: config.opencodeConfigDir,
      NODE_ENV: 'production'
    };

    // CloudCLI shells out to `claude` (both SDK subprocesses and the built-in
    // Shell tab's `claude --resume`). Prepend only CloudCLI's own private shim
    // directory (inside the plugin volume) so its children find the bundled
    // binaries; global PATH directories are owned by agents-hub and left as
    // inherited. CLAUDE_CLI_PATH points at the bundled binary as well.
    const { privateShimDir } = require('./agents');
    const ownShims = privateShimDir();
    if (fs.existsSync(ownShims)) {
      const pathEntries = (env.PATH || '').split(path.delimiter).filter(Boolean);
      const rest = pathEntries.filter((dir) => dir !== ownShims);
      env.PATH = [ownShims, ...rest].join(path.delimiter);
    }
    const override = (config.claudeCliPathOverride || '').trim();
    const bundled = override ? (fs.existsSync(override) ? override : null) : runtime.findBundledClaude();
    if (bundled) {
      env.CLAUDE_CLI_PATH = bundled;
      try { fs.chmodSync(bundled, 0o755); } catch { /* already executable */ }
    } else if (override) {
      this.log(`[warn] configured claude CLI path does not exist: ${override}`);
    }

    for (const [key, value] of Object.entries(config.extraEnv || {})) {
      // Never let a stray config entry inject a global API_KEY: it would force
      // x-api-key on every browser request and break the web UI.
      if (key === 'API_KEY') continue;
      if (typeof value === 'string') env[key] = value;
    }

    // Provider credential from the plugin secret store, when configured.
    const operatorHome = process.env.HOME || '/root';
    ensureGeminiSkillsLink(env.HOME || home, { operatorHome });
    if (typeof syncAgyAuth === 'function') {
      syncAgyAuth(env.HOME || home, { operatorHome });
    }
    const secrets = require('./config').loadSecrets();
    if (secrets.anthropicApiKey) env.ANTHROPIC_API_KEY = secrets.anthropicApiKey;
    return attachCmdcAuth(env, path.join(process.env.CLOUDCLI_VOLUME_DIR || runtime.RUNTIME_DIR), { usageHome: home });
  }

  health() {
    return new Promise((resolve) => {
      if (!this.port) return resolve(false);
      const req = http.get(
        { host: '127.0.0.1', port: this.port, path: '/health', timeout: HEALTH_TIMEOUT_MS },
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
    const entry = runtime.cloudcliEntry();
    if (!fs.existsSync(entry)) {
      this.state = 'missing';
      this.lastError = `CloudCLI is not installed (expected ${entry})`;
      return { ok: false, error: this.lastError };
    }

    this.state = 'starting';
    this.lastError = null;
    this.port = config.cloudcliPort;
    this.stopping = false;

    const env = this.buildEnv(config);
    this.log(`spawning CloudCLI on ${env.HOST}:${this.port}`);
    const node = runtime.resolveNode();
    if (!node.managed) this.log(`[warn] using system Node.js ${node.version}; managed runtime not installed`);
    const child = spawn(node.bin, [entry], {
      cwd: runtime.currentRoot(),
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
      this.log(`CloudCLI exited (code=${code}, signal=${signal || 'none'})`);
      if (this.child === child) this.child = null;
      this.state = 'stopped';
      this.startedAt = null;
      if (!this.stopping && code !== 0) {
        this.lastError = `CloudCLI exited with code ${code}`;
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
      this.lastError = 'CloudCLI did not become healthy in time';
      return { ok: false, error: this.lastError };
    }

    this.state = 'running';
    this.startedAt = new Date().toISOString();
    this.autoRestarts = 0;
    this.log(`CloudCLI healthy at ${this.url()}`);
    return { ok: true, url: this.url(), pid: this.pid };
  }

  async stop() {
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
    this.log('CloudCLI stopped');
    return { ok: true };
  }

  async restart() {
    await this.stop();
    this.autoRestarts = 0;
    return this.start();
  }

  describe() {
    return {
      state: this.state,
      pid: this.pid,
      port: this.port,
      url: this.url(),
      publicUrl: this.publicUrl(process.env.LWT_HOST_PUBLIC_IP || ''),
      startedAt: this.startedAt,
      lastError: this.lastError,
      logTail: this.logs.slice(-60)
    };
  }
}

module.exports = { CloudcliSupervisor };
