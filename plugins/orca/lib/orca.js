'use strict';

/**
 * Orca headless server (`orcad`) process supervisor.
 *
 * Launches `orcad/orcad-server.js` directly using the bundled Node runtime
 * inside `<volume>/runtime/current`, syncs shared agent state with `agents-hub`
 * (using `preferNewer: true` so rotated OAuth tokens are preserved), captures
 * readiness & pairing URLs from stdout, and manages graceful shutdown.
 *
 * @module orca/supervisor
 */

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const runtime = require('./runtime');
const configStore = require('./config');
const { resolveLib } = require('./runtime-lib');
const { attachSharedAgentEnv, syncSharedAgentState } = resolveLib('cmdc-auth');

const MAX_LOG_LINES = 400;
const READY_TIMEOUT_MS = 60 * 1000;
const MAX_AUTO_RESTARTS = 3;
const AGENTS_HUB_WAIT_TIMEOUT_MS = 5000;
const AGENTS_HUB_POLL_MS = 250;
const RECONCILE_DELAYS_MS = [8000, 30000];
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const PATH_CANDIDATES = ['/usr/local/sbin', '/usr/local/bin'];

const SHARED_DAEMON_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'IS_SANDBOX'];

function readProcEnv(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`);
    const out = {};
    for (const part of raw.toString('utf8').split('\0')) {
      const idx = part.indexOf('=');
      if (idx > 0) out[part.slice(0, idx)] = part.slice(idx + 1);
    }
    return out;
  } catch {
    return null;
  }
}

function readProcCmdline(pid) {
  if (process.platform !== 'linux') return '';
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ');
  } catch {
    return '';
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function daemonEnvDrifted(procEnv, expectedEnv) {
  if (!procEnv || !expectedEnv) return false;
  for (const key of SHARED_DAEMON_ENV_KEYS) {
    const want = expectedEnv[key];
    if (want && procEnv[key] !== want) return true;
  }
  return false;
}

function listOrcaDaemonRecords(dataDir) {
  const daemonDir = path.join(dataDir, 'daemon');
  const records = [];
  let entries = [];
  try { entries = fs.readdirSync(daemonDir); } catch { return records; }
  for (const name of entries) {
    if (!/^(daemon-v\d+|pty-host-v\d+)\.pid$/.test(name)) continue;
    const pidFile = path.join(daemonDir, name);
    try {
      const rec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      const pid = Number.parseInt(rec && rec.pid, 10);
      if (!Number.isInteger(pid) || pid <= 1) continue;
      records.push({
        name,
        pidFile,
        sockFile: pidFile.replace(/\.pid$/, '.sock'),
        pid,
        expectedNeedle: name.startsWith('daemon-') ? 'daemon-entry.js' : 'orca-terminal-host'
      });
    } catch { /* ignore invalid record */ }
  }
  return records;
}

function detectCloudcliVolume() {
  if (process.env.LWT_VOLUME_CLOUDCLI && fs.existsSync(process.env.LWT_VOLUME_CLOUDCLI)) {
    return process.env.LWT_VOLUME_CLOUDCLI;
  }
  const sibling = path.join(path.dirname(configStore.VOLUME_DIR), 'cloudcli');
  if (fs.existsSync(sibling)) return sibling;
  return '';
}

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

function probeTcp(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const done = (ok) => {
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

class OrcaSupervisor {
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
    this.pairing = {
      boundEndpoint: '',
      advertisedEndpoint: '',
      pairingUrl: '',
      webClientUrl: '',
      terminalDaemonStatus: '',
      build: '',
      updatedAt: null
    };
    this.lastReconcileAt = null;
    this.lastReconcileSummary = null;
    this._reconcileTimers = [];
    this._reconcileInterval = null;
    this._opLock = Promise.resolve();
  }

  _withLock(fn) {
    const next = this._opLock.then(fn, fn);
    this._opLock = next.catch(() => {});
    return next;
  }

  log(text) {
    const lines = String(text || '').split(/\r?\n/).filter((l) => l.length > 0);
    for (const line of lines) {
      this.logs.push(`[${new Date().toISOString()}] ${line}`);
      this.parseOutputLine(line);
    }
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
  }

  parseOutputLine(rawLine) {
    const line = String(rawLine || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    const setPair = (key, val) => {
      this.pairing[key] = val.trim();
      this.pairing.updatedAt = new Date().toISOString();
    };
    let m;
    if ((m = /^Bound endpoint:\s*(.+)$/i.exec(line))) setPair('boundEndpoint', m[1]);
    else if ((m = /^Advertised endpoint:\s*(.+)$/i.exec(line))) setPair('advertisedEndpoint', m[1]);
    else if ((m = /^Pairing URL:\s*(orca:\/\/\S+)/i.exec(line))) setPair('pairingUrl', m[1]);
    else if ((m = /^(?:Web(?: client)? URL|Browser URL):\s*(https?:\/\/\S+)/i.exec(line))) setPair('webClientUrl', m[1]);
    else if ((m = /^Terminal daemon:\s*(.+)$/i.exec(line))) setPair('terminalDaemonStatus', m[1]);
    else if ((m = /^Build:\s*(.+)$/i.exec(line))) setPair('build', m[1]);
    else if (line.startsWith('{') && line.includes('"boundEndpoint"')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.boundEndpoint) setPair('boundEndpoint', String(parsed.boundEndpoint));
        if (parsed.advertisedEndpoint) setPair('advertisedEndpoint', String(parsed.advertisedEndpoint));
        if (parsed.pairing && parsed.pairing.url) setPair('pairingUrl', String(parsed.pairing.url));
        if (parsed.pairing && parsed.pairing.webClientUrl) setPair('webClientUrl', String(parsed.pairing.webClientUrl));
      } catch { /* ignore non-json */ }
    }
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
      if (await probeHttpHealth(port, '/health', Math.min(800, pollMs * 3))) return true;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    this.log(`[warn] agents-hub not ready on 127.0.0.1:${port} after ${timeoutMs}ms; continuing with local sync`);
    return false;
  }

  reconcileSharedState(env) {
    if (typeof syncSharedAgentState !== 'function') return null;
    const operatorHome = process.env.HOME || '/root';
    const targetHome = (env && env.HOME) || runtime.orcaHome();
    const summary = syncSharedAgentState(targetHome, {
      operatorHome,
      claudeConfigDir: env && env.CLAUDE_CONFIG_DIR,
      codexHome: env && env.CODEX_HOME,
      opencodeConfigDir: env && env.OPENCODE_CONFIG_DIR,
      preferNewer: true,
      syncClaudeEnv: true
    });
    // Also align Orca's internal codex-runtime-home if present so Orca
    // terminals see AGENTS.md and shared skills while keeping hooks.json.
    const orcaCodexHome = path.join(runtime.orcaDataDir(), 'codex-runtime-home', 'home');
    if (fs.existsSync(orcaCodexHome) && typeof resolveLib === 'function') {
      try {
        const authLib = resolveLib('cmdc-auth');
        if (authLib && typeof authLib.ensureCodexSharedLinks === 'function') {
          authLib.ensureCodexSharedLinks(orcaCodexHome, { operatorHome });
        }
      } catch { /* non-fatal */ }
    }
    if (summary && summary.claudeEnv && summary.claudeEnv.synced) {
      this.log('[sync] repaired managed claude env in CLAUDE_CONFIG_DIR/settings.json');
    }
    this.lastReconcileAt = new Date().toISOString();
    this.lastReconcileSummary = summary ? {
      agyAction: summary.agyAuth && summary.agyAuth.action ? summary.agyAuth.action : (summary.agyAuth && summary.agyAuth.reason) || 'checked'
    } : null;
    return summary;
  }

  scheduleReconcile(env) {
    this.clearReconcileTimers();
    const run = () => {
      if (this.stopping || this.state !== 'running') return;
      try { this.reconcileSharedState(env); } catch (err) {
        this.log(`[warn] reconcile failed: ${err && err.message}`);
      }
    };
    for (const delay of RECONCILE_DELAYS_MS) {
      const t = setTimeout(run, delay);
      if (typeof t.unref === 'function') t.unref();
      this._reconcileTimers.push(t);
    }
    this._reconcileInterval = setInterval(run, RECONCILE_INTERVAL_MS);
    if (typeof this._reconcileInterval.unref === 'function') this._reconcileInterval.unref();
  }

  buildEnv(config) {
    const home = runtime.orcaHome();
    const data = runtime.orcaDataDir();
    const cfg = runtime.orcaConfigDir();
    const cache = runtime.orcaCacheDir();
    for (const dir of [home, data, cfg, cache]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const env = { ...process.env };
    env.HOME = home;
    env.ORCA_USER_DATA = data;
    env.ORCA_USER_DATA_PATH = data;
    env.XDG_CONFIG_HOME = cfg;
    env.XDG_CACHE_HOME = cache;
    env.XDG_DATA_HOME = path.join(home, '.local', 'share');
    if (!env.IS_SANDBOX) env.IS_SANDBOX = '1';

    const pathParts = (env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const extra of PATH_CANDIDATES) {
      if (!pathParts.includes(extra)) pathParts.unshift(extra);
    }
    env.PATH = pathParts.join(path.delimiter);

    const cloudcliVolume = detectCloudcliVolume();
    const operatorHome = process.env.HOME || '/root';
    try {
      const targetGitConfig = path.join(home, '.gitconfig');
      if (!fs.existsSync(targetGitConfig)) {
        const sourceGitConfig = path.join(operatorHome, '.gitconfig');
        if (operatorHome !== home && fs.existsSync(sourceGitConfig)) {
          fs.copyFileSync(sourceGitConfig, targetGitConfig);
        } else {
          fs.writeFileSync(targetGitConfig, '[user]\n\tname = Orca User\n\temail = orca@localhost\n', 'utf8');
        }
      }
    } catch { /* ignore */ }
    let sharedEnv = env;
    if (typeof attachSharedAgentEnv === 'function') {
      sharedEnv = attachSharedAgentEnv(env, {
        operatorHome,
        cloudcliVolume,
        preferNewer: true
      });
    }
    if (config && config.extraEnv && typeof config.extraEnv === 'object') {
      for (const [k, v] of Object.entries(config.extraEnv)) {
        if (v !== undefined && v !== null && String(v).length > 0) sharedEnv[k] = String(v);
      }
    }
    return sharedEnv;
  }

  buildArgs(config) {
    const args = [
      runtime.orcadEntryPath(),
      '--bind', config.listenHost || '127.0.0.1',
      '--port', String(config.servePort || 18106)
    ];
    if (config.pairingAddress) {
      args.push('--pairing-address', config.pairingAddress);
    }
    if (config.allowPublic) {
      args.push('--allow-public');
    } else if (config.refusePublic) {
      args.push('--refuse-public');
    }
    if (config.grantDesktopControl) {
      args.push('--grant-desktop-control');
    }
    if (config.enableWebClient && runtime.hasWebClient()) {
      args.push('--web-client-root', runtime.webClientDir());
    }
    return args;
  }

  async waitForReady(port, hasWeb) {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.stopping || !this.child || this.child.exitCode != null || this.child.signalCode != null) {
        return false;
      }
      const ok = hasWeb
        ? await probeHttpHealth(port, '/web-index.html', 1200)
        : await probeTcp(port, 1000);
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  async reapDriftedOrcaDaemon(expectedEnv) {
    if (process.platform !== 'linux') return { reaped: false, reason: 'non-linux' };
    const records = listOrcaDaemonRecords(runtime.orcaDataDir());
    if (records.length === 0) return { reaped: false, reason: 'no-records' };

    const matching = [];
    let drifted = false;
    for (const rec of records) {
      if (!isProcessAlive(rec.pid)) continue;
      const cmdline = readProcCmdline(rec.pid);
      if (!cmdline || !cmdline.includes(rec.expectedNeedle)) continue;
      matching.push(rec);
      const procEnv = readProcEnv(rec.pid);
      if (daemonEnvDrifted(procEnv, expectedEnv)) drifted = true;
    }
    if (!drifted) return { reaped: false, reason: 'aligned' };

    this.log(`[reap] detected drifted Orca daemon env (${matching.map((r) => `${r.expectedNeedle}:${r.pid}`).join(', ')}); stopping so terminals inherit shared agent dirs`);
    // Stop pty-host first, then daemon-entry.js.
    const ordered = [...matching].sort((a, b) => (a.expectedNeedle === 'orca-terminal-host' ? -1 : 1) - (b.expectedNeedle === 'orca-terminal-host' ? -1 : 1));
    for (const rec of ordered) {
      try { process.kill(rec.pid, 'SIGTERM'); } catch { /* ignore */ }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && ordered.some((r) => isProcessAlive(r.pid))) {
      await new Promise((r) => setTimeout(r, 150));
    }
    for (const rec of ordered) {
      if (isProcessAlive(rec.pid)) {
        try { process.kill(rec.pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
    for (const rec of ordered) {
      if (!isProcessAlive(rec.pid)) {
        try { fs.unlinkSync(rec.pidFile); } catch { /* ignore */ }
        try { fs.unlinkSync(rec.sockFile); } catch { /* ignore */ }
      }
    }
    return { reaped: true, pids: ordered.map((r) => r.pid) };
  }

  reclaimStaleLockIfNeeded(env) {
    const lockPath = path.join(runtime.orcaDataDir(), 'orcad.lock');
    if (!fs.existsSync(lockPath)) return false;
    const nodeBin = runtime.bundledNodePath();
    const entry = runtime.orcadEntryPath();
    if (!nodeBin || !fs.existsSync(entry)) return false;
    try {
      const check = spawnSync(nodeBin, [entry, '--reclaim-stale-lock'], {
        env,
        encoding: 'utf8',
        timeout: 10000
      });
      const detail = `${check.stdout || ''}\n${check.stderr || ''}`.trim();
      if (check.status === 0 || /stale|earlier boot|not answering/i.test(detail)) {
        const reclaim = spawnSync(nodeBin, [entry, '--reclaim-stale-lock', '--yes'], {
          env,
          encoding: 'utf8',
          timeout: 10000
        });
        const rdetail = `${reclaim.stdout || ''}\n${reclaim.stderr || ''}`.trim();
        this.log(`[reclaim] attempted stale lock reclaim (rc=${reclaim.status}): ${rdetail}`);
        return reclaim.status === 0;
      }
      if (detail) this.log(`[reclaim] kept existing orcad.lock (rc=${check.status}): ${detail}`);
    } catch (err) {
      this.log(`[warn] stale lock check failed: ${err && err.message}`);
    }
    return false;
  }

  start() {
    return this._withLock(() => this._startUnlocked());
  }

  async _startUnlocked() {
    if (this.state === 'running' || this.state === 'starting') return this.describe();
    if (runtime.detectLibc() === 'musl') {
      this.state = 'error';
      this.lastError = 'Orca orcad requires glibc (Ubuntu/Debian). Current container uses musl (Alpine).';
      this.log(`[error] ${this.lastError}`);
      return this.describe();
    }
    if (!runtime.orcaInstalled()) {
      this.state = 'not-installed';
      this.lastError = 'Orca server runtime is not installed yet.';
      return this.describe();
    }

    // Backfill runtime/state.json when an existing version was provisioned externally.
    try {
      const existingState = runtime.readState();
      const activeVer = runtime.currentVersionFromLink();
      if (activeVer && (!existingState || !existingState.activatedAt)) {
        runtime.writeState({
          activeVersion: activeVer,
          activatedAt: new Date().toISOString(),
          hasWebClient: runtime.hasWebClient()
        });
      }
    } catch { /* non-fatal */ }

    this.stopping = false;
    this.state = 'starting';
    this.lastError = null;
    const config = this.getConfig();
    this.port = config.servePort || 18106;

    await this.waitForAgentsHub();
    if (this.stopping) {
      this.state = 'stopped';
      return this.describe();
    }

    const env = this.buildEnv(config);
    try { this.reconcileSharedState(env); } catch (err) {
      this.log(`[warn] initial reconcile failed: ${err && err.message}`);
    }
    try { await this.reapDriftedOrcaDaemon(env); } catch (err) {
      this.log(`[warn] drifted daemon check failed: ${err && err.message}`);
    }
    this.reclaimStaleLockIfNeeded(env);
    const args = this.buildArgs(config);
    const nodeBin = runtime.bundledNodePath();
    const cwd = (config.workspacesRoot && fs.existsSync(config.workspacesRoot))
      ? config.workspacesRoot
      : runtime.orcaHome();

    this.pairing = {
      boundEndpoint: '',
      advertisedEndpoint: '',
      pairingUrl: '',
      webClientUrl: '',
      terminalDaemonStatus: '',
      build: '',
      updatedAt: null
    };
    this.log(`[start] spawning orcad on ${config.listenHost}:${this.port} (webClient=${config.enableWebClient && runtime.hasWebClient()})`);

    const child = spawn(nodeBin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.startedAt = new Date().toISOString();

    child.stdout.on('data', (chunk) => this.log(chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => this.log(chunk.toString('utf8')));
    child.on('exit', (code, signal) => {
      const wasStopping = this.stopping;
      this.child = null;
      this.clearReconcileTimers();
      this.log(`[exit] code=${code} signal=${signal}`);
      if (wasStopping) {
        this.state = 'stopped';
        return;
      }
      this.state = 'crashed';
      this.lastError = `orcad exited unexpectedly (code=${code}, signal=${signal})`;
      if (this.autoRestarts < MAX_AUTO_RESTARTS) {
        this.autoRestarts += 1;
        const delay = 1500 * this.autoRestarts;
        this.log(`[restart] scheduling auto-restart ${this.autoRestarts}/${MAX_AUTO_RESTARTS} in ${delay}ms`);
        const t = setTimeout(() => {
          if (!this.stopping) this.start().catch(() => {});
        }, delay);
        if (typeof t.unref === 'function') t.unref();
      }
    });

    const ready = await this.waitForReady(this.port, config.enableWebClient && runtime.hasWebClient());
    if (ready) {
      this.state = 'running';
      this.autoRestarts = 0;
      this.scheduleReconcile(env);
      this.log(`[ready] orcad healthy on 127.0.0.1:${this.port}`);
    } else if (this.state === 'starting') {
      this.state = 'error';
      this.lastError = `orcad did not become ready on 127.0.0.1:${this.port} within ${READY_TIMEOUT_MS / 1000}s`;
      this.log(`[error] ${this.lastError}`);
    }
    return this.describe();
  }

  stop() {
    return this._withLock(() => this._stopUnlocked());
  }

  async _stopUnlocked() {
    this.stopping = true;
    this.clearReconcileTimers();
    const child = this.child;
    if (!child || child.exitCode != null || child.signalCode != null) {
      this.child = null;
      this.state = 'stopped';
      return this.describe();
    }
    this.log('[stop] sending SIGTERM to orcad');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 6000);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
    });
    this.child = null;
    this.state = 'stopped';
    return this.describe();
  }

  restart() {
    return this._withLock(async () => {
      await this._stopUnlocked();
      this.autoRestarts = 0;
      return this._startUnlocked();
    });
  }

  createPairingOffer({ mobile = false, address = '' } = {}) {
    if (!runtime.orcaInstalled()) {
      return { ok: false, error: 'Orca runtime not installed' };
    }
    const config = this.getConfig();
    if (mobile && config.listenHost === '127.0.0.1' && !String(address || config.pairingAddress || '').trim()) {
      return {
        ok: false,
        error: '当前 orcad 仅监听 127.0.0.1，手机无法直连回环地址。请先在基础配置中填写「配对通告地址」并将监听改为 0.0.0.0 后重启。'
      };
    }
    const env = this.buildEnv(config);
    const args = ['pair', '--json'];
    if (mobile) args.push('--mobile');
    const addr = String(address || config.pairingAddress || (config.listenHost === '127.0.0.1' && !mobile ? '127.0.0.1' : '')).trim();
    if (addr) args.push('--address', addr);
    const res = spawnSync(runtime.orcaCliPath(), args, { env, encoding: 'utf8', timeout: 15000 });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const startIdx = (res.stdout || '').indexOf('{');
    if (startIdx >= 0) {
      try {
        const parsed = JSON.parse(res.stdout.slice(startIdx));
        const offer = parsed && typeof parsed.result === 'object' ? parsed.result : parsed;
        if (offer && offer.available === false) {
          return { ok: false, error: offer.guidance || offer.reason || 'pairing unavailable', offer };
        }
        const pairingUrl = (offer && (offer.pairingUrl || offer.url)) || '';
        const webClientUrl = (offer && offer.webClientUrl) || '';
        if (pairingUrl) this.pairing.pairingUrl = pairingUrl;
        if (webClientUrl) this.pairing.webClientUrl = webClientUrl;
        this.pairing.updatedAt = new Date().toISOString();
        return { ok: true, offer: { ...offer, pairingUrl, webClientUrl } };
      } catch { /* fall through */ }
    }
    if (res.status !== 0) {
      return { ok: false, error: combined || `pair exited ${res.status}` };
    }
    return { ok: true, raw: res.stdout };
  }

  describe() {
    const effectiveState = (!this.child && this.state === 'stopped' && !runtime.orcaInstalled())
      ? 'not-installed'
      : this.state;
    return {
      state: effectiveState,
      pid: this.child ? this.child.pid : null,
      port: this.port,
      startedAt: this.startedAt,
      lastError: this.lastError,
      autoRestarts: this.autoRestarts,
      hasWebClient: runtime.hasWebClient(),
      lastReconcileAt: this.lastReconcileAt,
      lastReconcileSummary: this.lastReconcileSummary,
      pairing: { ...this.pairing }
    };
  }
}

module.exports = { OrcaSupervisor, probeHttpHealth, probeTcp };
