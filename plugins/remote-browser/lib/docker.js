'use strict';

/**
 * Docker Socket Sidecar manager for the remote-browser plugin.
 *
 * Talks to `/var/run/docker.sock` through `node:http` (no external
 * dependencies). The browser Sidecar always shares loopback with LWT:
 *   - LWT in host network mode  -> Sidecar uses `--net=host`
 *   - LWT in bridge mode        -> Sidecar uses `--network container:<lwt-id>`
 *
 * @module remote-browser/docker
 */

const http = require('node:http');
const os = require('node:os');
const {
  DEFAULTS,
  getVolumeDir,
  isSafeProfileSubdir,
  validateUpstreamProxyUrl
} = require('./config');

const DEFAULT_SOCKET_PATH = '/var/run/docker.sock';
const DEFAULT_CONTAINER_PREFIX = 'lwt-browser';
const DEFAULT_VOLUME_SUFFIX = 'profile';
const PROFILE_DATA_DIR = '/data/agent-profile';
const EPHEMERAL_PROFILE_DIR = '/tmp/lwt-ephemeral-profile';

function normalizeProxyNoProxy(raw) {
  const required = ['127.0.0.1', 'localhost', '::1'];
  const parts = String(raw || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of required) {
    if (!parts.some((part) => part.toLowerCase() === entry.toLowerCase())) {
      parts.push(entry);
    }
  }
  return parts.join(',');
}

/**
 * Derive a safe environment suffix for Sidecar container/volume names.
 * Accepts an explicit value or falls back to LWT_ENV_MODE.
 */
function resolveEnvSuffix(value) {
  const raw = typeof value === 'string' && value.trim()
    ? value.trim()
    : String(process.env.LWT_ENV_MODE || process.env.LWT_ENV || 'default').trim();
  const sanitized = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return sanitized || 'default';
}

function resolveContainerName(config) {
  const configured = config && typeof config.containerName === 'string'
    ? config.containerName.trim()
    : '';
  if (configured) return configured;
  return `${DEFAULT_CONTAINER_PREFIX}-${resolveEnvSuffix()}`;
}

function resolveVolumeName(config) {
  const configured = config && typeof config.profileVolume === 'string'
    ? config.profileVolume.trim()
    : '';
  if (configured) return configured;
  return `${DEFAULT_CONTAINER_PREFIX}-${resolveEnvSuffix()}-${DEFAULT_VOLUME_SUFFIX}`;
}

/** Resolve the effective Chrome user-data directory for the Sidecar. */
function resolveProfileDataDir(config) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  if (cfg.sessionPersistence === 'ephemeral') return EPHEMERAL_PROFILE_DIR;
  if (isSafeProfileSubdir(cfg.profileSubdir)) {
    return `${PROFILE_DATA_DIR}/profiles/${cfg.profileSubdir.trim()}`;
  }
  return PROFILE_DATA_DIR;
}

/** Build the Sidecar container environment (pure; injectable processEnv for tests). */
function buildSidecarEnv(config, options = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const sourceEnv = options.processEnv || process.env;

  let httpProxy = sourceEnv.HTTP_PROXY || sourceEnv.http_proxy || '';
  let httpsProxy = sourceEnv.HTTPS_PROXY || sourceEnv.https_proxy || '';
  const configuredProxy = validateUpstreamProxyUrl(cfg.upstreamProxyUrl);
  if (configuredProxy.ok && configuredProxy.value) {
    httpProxy = configuredProxy.value;
    httpsProxy = configuredProxy.value;
  }
  const noProxy = normalizeProxyNoProxy(sourceEnv.NO_PROXY || sourceEnv.no_proxy || '');

  const env = [];
  if (httpProxy) {
    env.push(`HTTP_PROXY=${httpProxy}`);
    env.push(`http_proxy=${httpProxy}`);
  }
  if (httpsProxy) {
    env.push(`HTTPS_PROXY=${httpsProxy}`);
    env.push(`https_proxy=${httpsProxy}`);
  }
  env.push(`NO_PROXY=${noProxy}`);
  env.push(`no_proxy=${noProxy}`);
  env.push(`CDP_PORT=${cfg.internalCdpPort}`);
  env.push(`NOVNC_PORT=${cfg.internalWebPort}`);
  env.push(`WEB_PORT=${cfg.internalWebPort}`);
  env.push(`TZ=${cfg.timezone || DEFAULTS.timezone}`);
  env.push(`LANG=${cfg.locale || DEFAULTS.locale}`);
  env.push(`SCREEN_GEOMETRY=${cfg.screenGeometry || DEFAULTS.screenGeometry}`);
  env.push(`CHROME_ANTI_AUTOMATION=${cfg.antiAutomationFlags === false ? '0' : '1'}`);
  env.push(`CHROME_BLOCK_WEBRTC_LEAK=${cfg.blockWebRtcLeak === false ? '0' : '1'}`);
  env.push(`CHROME_SESSION_PERSISTENCE=${cfg.sessionPersistence === 'ephemeral' ? 'ephemeral' : 'persistent'}`);
  if (isSafeProfileSubdir(cfg.profileSubdir)) {
    env.push(`CHROME_PROFILE_SUBDIR=${cfg.profileSubdir.trim()}`);
  }
  env.push(`CHROME_USER_DATA_DIR=${PROFILE_DATA_DIR}`);
  env.push(
    'CHROME_EXTRA_ARGS='
    + `--user-data-dir=${PROFILE_DATA_DIR} `
    + '--remote-debugging-address=127.0.0.1 '
    + `--remote-debugging-port=${cfg.internalCdpPort}`
  );
  return env;
}

/** Build the complete Sidecar container create request (pure). */
function buildSidecarContainerConfig(config, netInfo, options = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const net = netInfo || { networkMode: 'host' };
  const volumeName = resolveVolumeName(cfg);
  const containerName = resolveContainerName(cfg);

  return {
    containerName,
    volumeName,
    payload: {
      Image: cfg.image,
      Env: buildSidecarEnv(cfg, options),
      HostConfig: {
        NetworkMode: net.networkMode,
        ShmSize: cfg.shmSizeMb * 1024 * 1024,
        Memory: cfg.memoryLimitMb * 1024 * 1024,
        Binds: [`${volumeName}:${PROFILE_DATA_DIR}`],
        RestartPolicy: { Name: 'no' }
      },
      Labels: {
        'lwt.plugin': 'remote-browser',
        'lwt.role': 'browser-sidecar'
      }
    }
  };
}

/**
 * Perform a Docker Engine API request over a Unix socket.
 *
 * @param {object|string} options  `{ socketPath, request, headers }` or socketPath string.
 * @param {string} method          HTTP method.
 * @param {string} apiPath         API path, e.g. `/containers/json`.
 * @param {object|string} [body]   JSON-serializable request body.
 * @returns {Promise<{statusCode:number, headers:object, body:string, json:object|null}>}
 */
function dockerRequest(options, method, apiPath, body) {
  const opts = typeof options === 'string' ? { socketPath: options } : (options || {});
  const socketPath = opts.socketPath || DEFAULT_SOCKET_PATH;
  const requestImpl = typeof opts.request === 'function' ? opts.request : http.request;

  return new Promise((resolve, reject) => {
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = Buffer.from(
        typeof body === 'string' ? body : JSON.stringify(body),
        'utf8'
      );
    }

    const headers = { Host: 'docker', ...(opts.headers || {}) };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }

    const req = requestImpl(
      {
        socketPath,
        method: String(method || 'GET').toUpperCase(),
        path: apiPath,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text) {
            try { json = JSON.parse(text); } catch { json = null; }
          }
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers || {},
            body: text,
            json
          });
        });
        res.on('error', reject);
      }
    );

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function responseJson(response) {
  if (!response || typeof response !== 'object') return null;
  if (response.json !== undefined) return response.json;
  if (typeof response.body === 'string' && response.body) {
    try { return JSON.parse(response.body); } catch { return null; }
  }
  return null;
}

class SidecarManager {
  /**
   * @param {object} [options]
   * @param {string} [options.socketPath]        Docker socket path.
   * @param {Function} [options.request]         Injectable `(method, apiPath, body)` transport.
   * @param {object} [options.config]            Static configuration fallback.
   * @param {Function} [options.getConfig]       Configuration provider (called per operation).
   * @param {Function} [options.onStateChange]   Optional state observer.
   */
  constructor(options = {}) {
    this.socketPath = options.socketPath
      || process.env.DOCKER_SOCKET_PATH
      || DEFAULT_SOCKET_PATH;
    this.request = typeof options.request === 'function'
      ? options.request
      : (method, apiPath, body) => dockerRequest({ socketPath: this.socketPath }, method, apiPath, body);
    this.config = options.config || null;
    this.getConfig = typeof options.getConfig === 'function' ? options.getConfig : null;
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

    this._startPromise = null;
    this._idleTimer = null;
    this._state = 'stopped';
    this._lastActivityAt = 0;
    this._endpoints = null;
  }

  _config(override) {
    const source = override
      || (this.getConfig ? this.getConfig() : null)
      || this.config
      || {};
    return { ...DEFAULTS, ...source };
  }

  _emitState(state, extra) {
    this._state = state;
    this._endpoints = extra || null;
    if (this.onStateChange) {
      try { this.onStateChange({ state, ...(extra || {}) }); } catch { /* observer must not break control plane */ }
    }
  }

  async _docker(method, apiPath, body) {
    const response = await this.request(method, apiPath, body);
    if (!response || typeof response !== 'object') {
      return { statusCode: 200, headers: {}, body: '', json: response ?? null };
    }
    if (response.json === undefined && response.statusCode === undefined && typeof response.body !== 'string') {
      return { statusCode: 200, headers: {}, body: '', json: response };
    }
    if (response.json === undefined && typeof response.body === 'string' && response.body) {
      try {
        return { ...response, json: JSON.parse(response.body) };
      } catch { /* keep plain body */ }
    }
    return response;
  }

  _errorMessage(response) {
    const json = responseJson(response);
    if (json && typeof json.message === 'string') return json.message;
    if (response && typeof response.body === 'string') return response.body;
    return `HTTP ${response ? response.statusCode : 'unknown'}`;
  }

  /** Detect whether LWT uses host networking or a bridge and share accordingly. */
  async detectNetworkMode() {
    const hostname = os.hostname();
    const response = await this._docker(
      'GET',
      `/containers/${encodeURIComponent(hostname)}/json`
    );
    if (response.statusCode !== 200) {
      throw new Error(`detectNetworkMode: cannot inspect ${hostname}: ${this._errorMessage(response)}`);
    }
    const info = responseJson(response) || {};
    const selfId = info.Id || hostname;
    const networkMode = info.HostConfig && info.HostConfig.NetworkMode;
    if (networkMode === 'host') {
      return { mode: 'host', networkMode: 'host', selfId };
    }
    return { mode: 'container', networkMode: `container:${selfId}`, selfId };
  }

  /** Build the Docker container create payload for the Browser Sidecar. */
  buildContainerConfig(config, netInfo) {
    return buildSidecarContainerConfig(this._config(config), netInfo);
  }

  /** Create the named profile volume (idempotent on the Docker Engine). */
  async ensureVolume(volumeName, config) {
    const cfg = this._config(config);
    const name = volumeName || resolveVolumeName(cfg);
    const response = await this._docker('POST', '/volumes/create', {
      Name: name,
      Labels: { 'lwt.plugin': 'remote-browser' }
    });
    if (![200, 201, 409].includes(response.statusCode)) {
      throw new Error(`ensureVolume: failed to create volume ${name}: ${this._errorMessage(response)}`);
    }
    return name;
  }

  async _waitExec(execId) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const response = await this._docker('GET', `/exec/${encodeURIComponent(execId)}/json`);
      const info = responseJson(response) || {};
      if (response.statusCode === 200 && info.Running === false) {
        if (typeof info.ExitCode === 'number' && info.ExitCode !== 0) {
          throw new Error(`exec ${execId} exited with code ${info.ExitCode}`);
        }
        return info;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`exec ${execId} did not finish in time`);
  }

  async _removeProfileViaExec(containerName, targetPath) {
    const created = await this._docker('POST', `/containers/${encodeURIComponent(containerName)}/exec`, {
      AttachStdout: false,
      AttachStderr: false,
      Tty: false,
      Cmd: ['rm', '-rf', '--', targetPath]
    });
    const execId = (responseJson(created) || {}).Id;
    if (![200, 201].includes(created.statusCode) || !execId) {
      throw new Error(`removeProfile: exec on ${containerName}: ${this._errorMessage(created)}`);
    }
    const started = await this._docker('POST', `/exec/${encodeURIComponent(execId)}/start`, {
      Detach: true,
      Tty: false
    });
    if (![200, 204].includes(started.statusCode)) {
      throw new Error(`removeProfile: start exec: ${this._errorMessage(started)}`);
    }
    await this._waitExec(execId);
  }

  async _clearStaleLocksViaExec(containerName, profileDir) {
    const script = [
      'for f in SingletonLock SingletonSocket SingletonCookie; do',
      '  rm -f -- "$1/$f" 2>/dev/null || true',
      'done'
    ].join('\n');
    const created = await this._docker('POST', `/containers/${encodeURIComponent(containerName)}/exec`, {
      AttachStdout: false,
      AttachStderr: false,
      Tty: false,
      Cmd: ['sh', '-c', script, '_', profileDir]
    });
    const execId = (responseJson(created) || {}).Id;
    if (![200, 201].includes(created.statusCode) || !execId) return false;
    const started = await this._docker('POST', `/exec/${encodeURIComponent(execId)}/start`, {
      Detach: true,
      Tty: false
    });
    if (![200, 204].includes(started.statusCode)) return false;
    try {
      await this._waitExec(execId);
      return true;
    } catch {
      return false;
    }
  }

  async _removeProfileViaOneOff(cfg, targetPath) {
    const volumeName = resolveVolumeName(cfg);
    await this.ensureVolume(volumeName, cfg);
    const created = await this._docker('POST', '/containers/create', {
      Image: cfg.image,
      Entrypoint: ['rm'],
      Cmd: ['-rf', '--', targetPath],
      HostConfig: {
        Binds: [`${volumeName}:${PROFILE_DATA_DIR}`],
        NetworkMode: 'none'
      },
      Labels: {
        'lwt.plugin': 'remote-browser',
        'lwt.role': 'browser-profile-gc'
      }
    });
    const containerId = (responseJson(created) || {}).Id;
    if (![200, 201].includes(created.statusCode) || !containerId) {
      throw new Error(`removeProfile: create gc container: ${this._errorMessage(created)}`);
    }
    try {
      const started = await this._docker('POST', `/containers/${encodeURIComponent(containerId)}/start`);
      if (![200, 204, 304].includes(started.statusCode)) {
        throw new Error(`removeProfile: start gc container: ${this._errorMessage(started)}`);
      }
      const waited = await this._docker('POST', `/containers/${encodeURIComponent(containerId)}/wait`);
      const waitJson = responseJson(waited) || {};
      if (waited.statusCode !== 200 || (typeof waitJson.StatusCode === 'number' && waitJson.StatusCode !== 0)) {
        throw new Error(`removeProfile: gc container exited with status ${waitJson.StatusCode ?? waited.statusCode}`);
      }
    } finally {
      await this._docker('DELETE', `/containers/${encodeURIComponent(containerId)}?force=1`).catch(() => {});
    }
  }

  /** Safely delete one persistent profile subdirectory from the Sidecar volume. */
  async removeProfileSubdir(subdir, config) {
    if (!isSafeProfileSubdir(subdir)) {
      throw Object.assign(new Error('invalid profile subdir'), { status: 400 });
    }
    const cfg = this._config(config);
    const key = subdir.trim();
    const targetPath = `${PROFILE_DATA_DIR}/profiles/${key}`;
    const containerName = resolveContainerName(cfg);
    const info = await this._inspectContainer(containerName);

    if (info && info.State && info.State.Running) {
      await this._removeProfileViaExec(containerName, targetPath);
    } else {
      await this._removeProfileViaOneOff(cfg, targetPath);
    }
    return { ok: true, removed: true, subdir: key, path: targetPath };
  }

  /** Endpoints where the bridge reaches the browser Web GUI and CDP port. */
  getEndpoints(config) {
    const cfg = this._config(config);
    if (cfg.mode === 'external') {
      return {
        webPort: cfg.externalWebPort,
        cdpPort: cfg.externalCdpPort,
        managed: false
      };
    }
    return {
      webPort: cfg.internalWebPort,
      cdpPort: cfg.internalCdpPort,
      managed: true
    };
  }

  _notifyState(state, extra) {
    this._emitState(state, extra);
  }

  async _inspectContainer(containerName) {
    const response = await this._docker(
      'GET',
      `/containers/${encodeURIComponent(containerName)}/json`
    );
    if (response.statusCode === 404) return null;
    if (response.statusCode !== 200) {
      throw new Error(`inspectContainer: ${containerName}: ${this._errorMessage(response)}`);
    }
    return responseJson(response) || {};
  }

  async _createContainer(cfg, netInfo) {
    const built = this.buildContainerConfig(cfg, netInfo);
    const query = `?name=${encodeURIComponent(built.containerName)}`;
    const response = await this._docker('POST', `/containers/create${query}`, built.payload);
    if (![200, 201, 409].includes(response.statusCode)) {
      throw new Error(`createContainer: ${built.containerName}: ${this._errorMessage(response)}`);
    }
    return built;
  }

  async _startContainer(containerName) {
    const response = await this._docker(
      'POST',
      `/containers/${encodeURIComponent(containerName)}/start`
    );
    if (![200, 204, 304, 404].includes(response.statusCode)) {
      throw new Error(`startContainer: ${containerName}: ${this._errorMessage(response)}`);
    }
    if (response.statusCode === 404) {
      throw new Error(`startContainer: container ${containerName} not found`);
    }
  }

  async start(config) {
    const cfg = this._config(config);
    const endpoints = this.getEndpoints(cfg);

    if (cfg.mode === 'external') {
      this.touchActivity(cfg);
      this._notifyState('external', endpoints);
      return {
        ok: true,
        managed: false,
        state: 'external',
        running: null,
        endpoints
      };
    }

    const netInfo = await this.detectNetworkMode();
    const volumeName = resolveVolumeName(cfg);
    const containerName = resolveContainerName(cfg);
    await this.ensureVolume(volumeName, cfg);

    let info = await this._inspectContainer(containerName);
    if (info) {
      const currentImage = info.Config && info.Config.Image;
      const currentNetwork = info.HostConfig && info.HostConfig.NetworkMode;
      const imageChanged = Boolean(currentImage && currentImage !== cfg.image);
      const networkChanged = Boolean(currentNetwork && currentNetwork !== netInfo.networkMode);
      if (imageChanged || networkChanged) {
        const removed = await this._docker(
          'DELETE',
          `/containers/${encodeURIComponent(containerName)}?force=1`
        );
        if (![200, 204, 404].includes(removed.statusCode)) {
          throw new Error(`removeContainer: ${containerName}: ${this._errorMessage(removed)}`);
        }
        info = null;
      }
    }
    if (!info) {
      await this._createContainer(cfg, netInfo);
      info = await this._inspectContainer(containerName);
    }

    const running = Boolean(info && info.State && info.State.Running);
    if (!running) {
      await this._startContainer(containerName);
    }

    const result = {
      ok: true,
      managed: true,
      state: 'running',
      running: true,
      containerName,
      volumeName,
      networkMode: netInfo.networkMode,
      endpoints
    };
    this.touchActivity(cfg);
    this._notifyState('running', result);
    return result;
  }

  async stop(config) {
    const cfg = this._config(config);
    const endpoints = this.getEndpoints(cfg);
    this._clearIdleTimer();

    if (cfg.mode === 'external') {
      this._notifyState('external', endpoints);
      return { ok: true, managed: false, state: 'external', running: null, endpoints };
    }

    const containerName = resolveContainerName(cfg);
    const info = await this._inspectContainer(containerName);
    if (!info) {
      this._notifyState('stopped', endpoints);
      return { ok: true, managed: true, state: 'stopped', running: false, containerName, endpoints };
    }

    if (info.State && info.State.Running) {
      const response = await this._docker(
        'POST',
        `/containers/${encodeURIComponent(containerName)}/stop?t=5`
      );
      if (![200, 204, 304, 404].includes(response.statusCode)) {
        throw new Error(`stop: ${containerName}: ${this._errorMessage(response)}`);
      }
    }

    this._notifyState('stopped', endpoints);
    return { ok: true, managed: true, state: 'stopped', running: false, containerName, endpoints };
  }

  async restart(config) {
    const cfg = this._config(config);
    const endpoints = this.getEndpoints(cfg);

    if (cfg.mode === 'external') {
      this._notifyState('external', endpoints);
      return { ok: true, managed: false, state: 'external', running: null, endpoints };
    }

    const containerName = resolveContainerName(cfg);
    const info = await this._inspectContainer(containerName);
    if (!info) {
      return this.start(cfg);
    }

    if (info.State && info.State.Running) {
      await this._clearStaleLocksViaExec(containerName, resolveProfileDataDir(cfg));
    }

    const response = await this._docker(
      'POST',
      `/containers/${encodeURIComponent(containerName)}/restart?t=5`
    );
    if (![200, 204, 304].includes(response.statusCode)) {
      throw new Error(`restart: ${containerName}: ${this._errorMessage(response)}`);
    }

    this.touchActivity(cfg);
    const result = {
      ok: true,
      managed: true,
      state: 'running',
      running: true,
      containerName,
      volumeName: resolveVolumeName(cfg),
      endpoints
    };
    this._notifyState('running', result);
    return result;
  }

  async status(config) {
    const cfg = this._config(config);
    const endpoints = this.getEndpoints(cfg);

    if (cfg.mode === 'external') {
      return {
        ok: true,
        mode: 'external',
        managed: false,
        state: 'external',
        running: null,
        endpoints
      };
    }

    const containerName = resolveContainerName(cfg);
    const volumeName = resolveVolumeName(cfg);
    let info = null;
    try {
      info = await this._inspectContainer(containerName);
    } catch (err) {
      return {
        ok: false,
        mode: 'managed',
        managed: true,
        state: 'unavailable',
        running: false,
        containerName,
        volumeName,
        endpoints,
        error: err && err.message ? err.message : String(err)
      };
    }

    if (!info) {
      return {
        ok: true,
        mode: 'managed',
        managed: true,
        state: 'not_created',
        running: false,
        containerName,
        volumeName,
        endpoints
      };
    }

    const state = (info.State && info.State.Status) || 'unknown';
    const running = Boolean(info.State && info.State.Running);
    return {
      ok: true,
      mode: 'managed',
      managed: true,
      state,
      running,
      containerName,
      containerId: info.Id || null,
      volumeName,
      networkMode: info.HostConfig && info.HostConfig.NetworkMode
        ? info.HostConfig.NetworkMode
        : null,
      endpoints
    };
  }

  /**
   * Wake the sidecar and deduplicate concurrent Web/CDP wake-up requests so
   * only one start sequence runs at a time.
   */
  ensureRunning(config) {
    const cfg = this._config(config);
    if (cfg.mode === 'external') {
      return Promise.resolve({
        ok: true,
        managed: false,
        state: 'external',
        running: null,
        endpoints: this.getEndpoints(cfg)
      });
    }

    if (this._startPromise) return this._startPromise;

    let promise;
    promise = (async () => {
      this.touchActivity(cfg);
      const result = await this.start(cfg);
      return result;
    })().finally(() => {
      if (this._startPromise === promise) this._startPromise = null;
    });
    this._startPromise = promise;
    return promise;
  }

  touchActivity(config) {
    const cfg = this._config(config);
    this._lastActivityAt = Date.now();
    this._clearIdleTimer();

    if (cfg.mode !== 'managed') return;
    const minutes = Number(cfg.idleTimeoutMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) return;

    const timeoutMs = Math.max(1, Math.round(minutes * 60 * 1000));
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (Date.now() - this._lastActivityAt < timeoutMs) {
        this.touchActivity(cfg);
        return;
      }
      Promise.resolve()
        .then(() => this.stop(cfg))
        .catch(() => { /* idle stop is best effort */ });
    }, timeoutMs);
    if (typeof this._idleTimer.unref === 'function') this._idleTimer.unref();
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  dispose() {
    this._clearIdleTimer();
  }
}

module.exports = {
  SidecarManager,
  dockerRequest,
  resolveEnvSuffix,
  resolveContainerName,
  resolveVolumeName,
  resolveProfileDataDir,
  buildSidecarEnv,
  buildSidecarContainerConfig,
  normalizeProxyNoProxy,
  isSafeProfileSubdir,
  validateUpstreamProxyUrl,
  DEFAULT_SOCKET_PATH,
  PROFILE_DATA_DIR,
  EPHEMERAL_PROFILE_DIR,
  getVolumeDir
};
