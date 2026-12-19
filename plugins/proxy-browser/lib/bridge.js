'use strict';

/**
 * Proxy Browser control-plane bridge and data-plane launcher.
 *
 * Control plane listens on 127.0.0.1:PORT (default 18098, platform ingress in
 * front). The independent data plane listens on 127.0.0.1:PROXY_BROWSER_DATA_PORT
 * (default 18099).
 *
 * REST surface (`/_control` prefix is accepted and stripped):
 *   GET    /health                               public liveness probe
 *   GET    /status                               runtime status
 *   GET    /config  | PUT /config                plugin configuration
 *   GET    /sites   | POST /sites                whitelist sites
 *   GET|PUT|DELETE /sites/:siteId
 *   DELETE /sites/:siteId/persistent-state       wipe proxy state / browser profile
 *   GET    /presets | POST /presets              fingerprint presets
 *   PUT|DELETE /presets/:presetId
 *   GET    /sessions | POST /sessions            open proxy/browser session
 *   GET|DELETE /sessions/:sessionId
 *   POST   /sessions/:sessionId/switch-confirm   cross-site switch confirmation
 *   GET    /sessions/:sessionId/diagnostics      debug-mode redacted diagnostics
 *   GET    / | /ui | /ui/index.html              self-contained console UI
 *
 * @module proxy-browser/bridge
 */

const fs = require('node:fs');
const path = require('node:path');

const pbConfig = require('./config');
const { EgressGuard, EgressError } = require('./egress');
const { SessionManager, SessionError } = require('./session-store');
const { RammerheadAdapter, createDataPlaneServer } = require('./rammerhead-adapter');
const { RemoteBrowserAdapter, RemoteBrowserError } = require('./remote-browser-adapter');
const { createPreviewService } = require('./preview');

const serverLib = pbConfig.resolveLib('server');
const { json, readBody, createAuthorizer, createBridgeServer } = serverLib;

const RISK_NOTICE_VERSION = 'v1';
const CONTROL_HOST = '127.0.0.1';
const DATA_HOST = '127.0.0.1';
const DEFAULT_CONTROL_PORT = 18098;
const DEFAULT_DATA_PORT = 18099;
const MAX_BODY_BYTES = 1024 * 1024;
const UI_INDEX_PATH = path.resolve(__dirname, '..', 'ui', 'index.html');

function parsePort(value, fallback) {
  if (value === 0) return 0;
  const parsed = Number.parseInt(String(value === undefined || value === null ? '' : value), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) return fallback;
  return parsed;
}

function decodePathSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('invalid path segment encoding'), { status: 400 });
  }
}

function buildNavigationUrl(site, ticket, navigationOrigin) {
  const entry = new URL(site.entryUrl);
  const base = new URL(navigationOrigin);
  const query = entry.search
    ? `${entry.search}&pb_ticket=${encodeURIComponent(ticket)}`
    : `?pb_ticket=${encodeURIComponent(ticket)}`;
  return `${base.origin}${entry.pathname || '/'}${query}${entry.hash || ''}`;
}

function serveUi(res) {
  let html;
  try {
    html = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  } catch {
    json(res, 404, { ok: false, error: 'ui/index.html not found' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store'
  });
  res.end(html);
}

/**
 * Build a Proxy Browser application instance without starting listeners.
 *
 * @param {object} [opts]
 * @param {string} [opts.volumeDir]
 * @param {number} [opts.controlPort]  `0` picks an ephemeral port (tests).
 * @param {number} [opts.dataPort]
 * @param {string} [opts.controlHost]
 * @param {string} [opts.dataHost]
 * @param {string} [opts.remoteBrowserBaseUrl]
 * @param {Function|object} [opts.remoteBrowserHttpImpl]
 * @param {string} [opts.remoteBrowserToken]
 * @param {string} [opts.remoteBrowserInternalSecret]
 * @param {string} [opts.internalSecret]
 * @param {object} [opts.egressGuard]
 * @param {object} [opts.sessionManager]
 * @param {object} [opts.rammerheadAdapter]
 * @param {object} [opts.remoteBrowserAdapter]
 * @param {number[]} [opts.pluginPorts]
 * @param {number[]} [opts.adminPorts]
 * @param {Function} [opts.logger]
 * @param {Function} [opts.now]
 */
function createApp(opts) {
  const options = opts || {};
  if (options.volumeDir) {
    process.env.PROXY_BROWSER_VOLUME_DIR = path.resolve(options.volumeDir);
  }
  const volumeDir = options.volumeDir ? path.resolve(options.volumeDir) : pbConfig.getVolumeDir();
  const controlPort = parsePort(options.controlPort !== undefined ? options.controlPort : process.env.PORT, DEFAULT_CONTROL_PORT);
  const dataPort = parsePort(
    options.dataPort !== undefined ? options.dataPort : process.env.PROXY_BROWSER_DATA_PORT,
    DEFAULT_DATA_PORT
  );
  const controlHost = options.controlHost || CONTROL_HOST;
  const dataHost = options.dataHost || DATA_HOST;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  const secrets = pbConfig.loadSecrets();
  const bootConfig = pbConfig.loadConfig();
  const internalSecret = typeof options.internalSecret === 'string'
    ? options.internalSecret
    : (process.env.LWT_INTERNAL_SECRET || '');

  const sessionManager = options.sessionManager || new SessionManager({
    volumeDir,
    encryptionKey: pbConfig.getEncryptionKeyBuffer(secrets),
    idleTimeoutMinutes: bootConfig.idleTimeoutMinutes,
    maxSessions: bootConfig.maxProxySessions
  });

  const initialPluginPorts = Array.isArray(options.pluginPorts) ? options.pluginPorts.slice() : [18091];
  if (controlPort > 0) initialPluginPorts.push(controlPort);
  if (dataPort > 0) initialPluginPorts.push(dataPort);
  const resolvedRemoteBaseUrl = options.remoteBrowserBaseUrl || process.env.REMOTE_BROWSER_BASE_URL || undefined;
  if (resolvedRemoteBaseUrl) {
    try {
      const rbUrl = new URL(resolvedRemoteBaseUrl);
      const rbPort = rbUrl.port ? Number(rbUrl.port) : (rbUrl.protocol === 'https:' ? 443 : 80);
      if (Number.isInteger(rbPort) && rbPort > 0 && !initialPluginPorts.includes(rbPort)) {
        // Skip adding test loopback fake remote ports when caller injected custom egressGuard.
        if (!options.egressGuard) initialPluginPorts.push(rbPort);
      }
    } catch { /* validated by RemoteBrowserAdapter */ }
  }
  const egressGuard = options.egressGuard || new EgressGuard({
    sites: () => pbConfig.loadSites(),
    adminPorts: options.adminPorts,
    pluginPorts: initialPluginPorts,
    allowAllPublicHosts: () => Boolean(pbConfig.loadConfig().unrestrictedDebugMode)
  });
  if (!egressGuard._customAllowAllPublic) {
    egressGuard.allowAllPublicHosts = () => Boolean(pbConfig.loadConfig().unrestrictedDebugMode);
  }

  const rammerheadAdapter = options.rammerheadAdapter || new RammerheadAdapter({ volumeDir });
  const remoteBrowserAdapter = options.remoteBrowserAdapter || new RemoteBrowserAdapter({
    baseUrl: resolvedRemoteBaseUrl,
    httpImpl: options.remoteBrowserHttpImpl,
    bridgeToken: options.remoteBrowserToken || process.env.REMOTE_BROWSER_BRIDGE_TOKEN || '',
    internalSecret: options.remoteBrowserInternalSecret !== undefined
      ? options.remoteBrowserInternalSecret
      : internalSecret,
    volumeDir: options.remoteBrowserVolumeDir
  });

  const previewService = createPreviewService({
    sessionManager,
    egressGuard,
    getSites: () => pbConfig.loadSites(),
    getPreset: (presetId) => pbConfig.getPreset(presetId),
    limits: options.previewLimits,
    requestImpl: options.previewRequestImpl,
    maxPreviews: options.previewMaxPreviews,
    autoSweep: options.previewAutoSweep
  });

  const logs = [];
  const userLogger = typeof options.logger === 'function' ? options.logger : null;
  const dataLogger = (entry) => {
    logs.push(entry);
    if (userLogger) {
      try { userLogger(entry); } catch { /* logging must not break requests */ }
    }
  };

  const dataPlane = createDataPlaneServer({
    sessionManager,
    egressGuard,
    volumeDir,
    host: dataHost,
    port: dataPort,
    rammerheadInfo: rammerheadAdapter.info,
    rejectUnauthorized: options.rejectUnauthorized,
    upstreamTimeoutMs: options.upstreamTimeoutMs,
    getDataPlaneOrigin: () => pbConfig.loadConfig().dataPlaneOrigin,
    logger: dataLogger
  });
  rammerheadAdapter.dataPlane = dataPlane;

  let debugExpiresAtMs = (bootConfig.debugMode && !bootConfig.unrestrictedDebugMode && bootConfig.debugTtlMinutes > 0)
    ? now() + bootConfig.debugTtlMinutes * 60000
    : null;

  function effectiveMaxSessions(cfg) {
    return cfg.unrestrictedDebugMode ? Math.max(cfg.maxProxySessions, 32) : cfg.maxProxySessions;
  }

  function effectiveIdleTimeoutMs(cfg) {
    return cfg.unrestrictedDebugMode ? 0 : cfg.idleTimeoutMinutes * 60000;
  }

  function debugEnabled(cfg) {
    if (cfg.unrestrictedDebugMode) return true;
    if (!cfg.debugMode) return false;
    if (cfg.debugTtlMinutes === 0) return true;
    return debugExpiresAtMs === null || now() < debugExpiresAtMs;
  }

  function debugInfo(cfg) {
    const unrestricted = Boolean(cfg.unrestrictedDebugMode);
    const active = debugEnabled(cfg);
    const permanent = active && (unrestricted || cfg.debugTtlMinutes === 0 || debugExpiresAtMs === null);
    const remainingSeconds = (active && !permanent && debugExpiresAtMs !== null)
      ? Math.max(0, Math.ceil((debugExpiresAtMs - now()) / 1000))
      : 0;
    return {
      enabled: active,
      unrestricted,
      permanent,
      remainingSeconds,
      ttlMinutes: cfg.debugTtlMinutes,
      maxSessions: effectiveMaxSessions(cfg),
      idleTimeoutMinutes: unrestricted ? 0 : cfg.idleTimeoutMinutes,
      expiresAt: (active && !permanent && debugExpiresAtMs !== null) ? new Date(debugExpiresAtMs).toISOString() : null
    };
  }

  function applyConfigRuntime(next, previous, rawPatch) {
    sessionManager.setMaxSessions(effectiveMaxSessions(next));
    sessionManager.idleTimeoutMs = effectiveIdleTimeoutMs(next);
    if (typeof sessionManager.setDiagnosticsLimit === 'function') {
      sessionManager.setDiagnosticsLimit(next.unrestrictedDebugMode ? 2000 : 200);
    }
    if (next.unrestrictedDebugMode || (next.debugMode && next.debugTtlMinutes === 0)) {
      debugExpiresAtMs = null;
      return;
    }
    if (!next.debugMode) {
      debugExpiresAtMs = null;
      return;
    }
    const expired = debugExpiresAtMs !== null && now() >= debugExpiresAtMs;
    const patchTouchedTtl = rawPatch && Object.prototype.hasOwnProperty.call(rawPatch, 'debugTtlMinutes');
    if (!previous || !previous.debugMode || expired || debugExpiresAtMs === null || patchTouchedTtl) {
      debugExpiresAtMs = now() + next.debugTtlMinutes * 60000;
    }
  }
  applyConfigRuntime(bootConfig, null, null);

  function riskState(cfg) {
    return {
      currentVersion: RISK_NOTICE_VERSION,
      acknowledged: cfg.riskNoticeAckVersion === RISK_NOTICE_VERSION
    };
  }

  function riskAcknowledged(cfg, bodyVersion) {
    if (cfg.riskNoticeAckVersion !== RISK_NOTICE_VERSION) return false;
    if (typeof bodyVersion === 'string' && bodyVersion.trim() && bodyVersion.trim() !== RISK_NOTICE_VERSION) {
      return false;
    }
    return true;
  }

  function dataPlaneAddress() {
    return dataPlane.address().origin;
  }

  function resolveProxyNavigation() {
    const cfg = pbConfig.loadConfig();
    const nav = pbConfig.resolveDataPlaneNavigation(cfg, dataPlaneAddress());
    if (!nav.ok) {
      throw new SessionError(
        nav.code || 'data_plane_origin_unconfigured',
        503,
        nav.message || 'proxy data plane origin is not configured'
      );
    }
    return nav;
  }

  function dataPlaneNavigationStatus(cfg) {
    const nav = pbConfig.resolveDataPlaneNavigation(cfg, dataPlaneAddress());
    if (nav.ok) return { ready: true, mode: nav.mode, origin: nav.origin };
    return { ready: false, code: nav.code, message: nav.message };
  }

  function createProxySession(site, navigation) {
    const nav = navigation || resolveProxyNavigation();
    if (site && site.proxyEngine === 'rammerhead' && !rammerheadAdapter.isInstalled()) {
      throw new SessionError('rammerhead_not_installed', 503, '该站点启用了 Rammerhead 引擎，但运行卷内尚未安装 Rammerhead');
    }
    const created = sessionManager.createSession({ site, channel: 'proxy' });
    try {
      sessionManager.markStarting(created.sessionId);
      const ready = sessionManager.markReady(created.sessionId, {
        engine: site && site.proxyEngine === 'rammerhead' ? 'rammerhead' : 'builtin-forwarder'
      });
      const ticket = sessionManager.issueTicket(ready.sessionId, { audience: 'data', ttlMs: 30000 });
      const navigationUrl = buildNavigationUrl(site, ticket, nav.origin);
      return {
        sessionId: ready.sessionId,
        siteId: ready.siteId,
        channel: ready.channel,
        persistence: ready.persistence,
        egressMode: ready.egressMode,
        ticket,
        dataOrigin: nav.origin,
        navigationUrl,
        expiresAt: ready.expiresAt
      };
    } catch (err) {
      try { sessionManager.closeSession(created.sessionId); } catch { /* ignore */ }
      throw err;
    }
  }

  async function createBrowserSession(site) {
    const created = sessionManager.createSession({ site, channel: 'browser' });
    try {
      sessionManager.markStarting(created.sessionId);
      const preset = pbConfig.getPreset(site.fingerprintPresetId);
      const result = await remoteBrowserAdapter.openSite(site, preset, {
        sessionId: created.sessionId
      });
      const ready = sessionManager.markReady(created.sessionId, { engine: 'remote-browser' });
      sessionManager.recordDiagnostic({
        event: 'browser_session.opened',
        action: 'open',
        result: 'ok',
        siteId: site.siteId,
        sessionId: ready.sessionId,
        channel: 'browser'
      });
      return {
        sessionId: ready.sessionId,
        siteId: ready.siteId,
        channel: ready.channel,
        persistence: ready.persistence,
        egressMode: ready.egressMode,
        workbenchUrl: result.webUrl || null,
        targetId: result.targetId || null,
        entryUrl: site.entryUrl,
        remoteBrowser: {
          webUrl: result.webUrl || null,
          targetId: result.targetId || null
        },
        expiresAt: ready.expiresAt
      };
    } catch (err) {
      try { sessionManager.markFailed(created.sessionId, err); } catch { /* ignore */ }
      if (err instanceof RemoteBrowserError || (err && err.status)) throw err;
      throw new RemoteBrowserError('remote_browser_open_failed', 502, err && err.message ? err.message : 'remote browser open failed');
    }
  }

  async function openSessionForSite(site, channel, navigation) {
    if (channel === 'browser') return createBrowserSession(site);
    return createProxySession(site, navigation);
  }

  function resolveRequestedChannel(site, rawOverride) {
    if (rawOverride === undefined || rawOverride === null || rawOverride === '') return site.channel;
    if (rawOverride !== 'proxy' && rawOverride !== 'browser') {
      throw Object.assign(new Error('channel must be "proxy" or "browser"'), {
        status: 400,
        code: 'invalid_channel'
      });
    }
    return rawOverride;
  }

  function sendSessionError(res, err) {
    const status = err && err.status ? err.status : 500;
    const payload = {
      ok: false,
      error: err && err.code ? err.code : (status === 500 ? 'internal_error' : 'request_failed'),
      code: err && err.code ? err.code : undefined,
      message: err && err.message ? err.message : 'request failed'
    };
    if (err && err.details && typeof err.details === 'object') {
      for (const key of ['maxSessions', 'targetSiteId', 'targetSiteName', 'host']) {
        if (err.details[key] !== undefined) payload[key] = err.details[key];
      }
    }
    json(res, status, payload);
  }

  function requireSite(siteIdRaw) {
    let siteId;
    try {
      siteId = pbConfig.normalizeSiteId(siteIdRaw);
    } catch (err) {
      throw Object.assign(new Error(err.message || 'invalid siteId'), { status: 400, code: 'invalid_site_id' });
    }
    const site = pbConfig.getSite(siteId);
    if (!site) throw Object.assign(new Error('site not found'), { status: 404, code: 'site_not_found' });
    return site;
  }

  const routes = {
    'GET /health': async (_req, res) => {
      let remoteBrowserReady = false;
      try {
        const probe = await remoteBrowserAdapter.health();
        remoteBrowserReady = Boolean(probe && probe.available);
      } catch { remoteBrowserReady = false; }
      const rhStatus = rammerheadAdapter.status();
      json(res, 200, {
        ok: true,
        service: 'proxy-browser-bridge',
        version: '0.1.0',
        uptimeSeconds: Math.round(process.uptime()),
        engines: {
          rammerhead: Boolean(rhStatus.rammerheadInstalled && rhStatus.rammerheadIntegrated),
          rammerheadInstalled: Boolean(rhStatus.rammerheadInstalled),
          rammerheadIntegrated: Boolean(rhStatus.rammerheadIntegrated),
          rammerheadRunning: Boolean(rhStatus.rammerheadRunning),
          builtinForwarder: true,
          remoteBrowser: remoteBrowserReady
        }
      });
    },

    'GET /status': async (_req, res) => {
      const cfg = pbConfig.loadConfig();
      let remoteBrowser = { available: false, ok: false };
      try {
        remoteBrowser = await remoteBrowserAdapter.status();
      } catch (err) {
        remoteBrowser = { available: false, ok: false, error: err && err.code ? err.code : 'remote_browser_unreachable' };
      }
      const siteIssues = pbConfig.loadSiteIssues();
      json(res, 200, {
        ok: true,
        bridge: { version: '0.1.0', pid: process.pid, controlPort, dataPort },
        config: pbConfig.publicView(cfg, secrets),
        riskNotice: riskState(cfg),
        debug: debugInfo(cfg),
        engines: {
          rammerhead: rammerheadAdapter.status(),
          remoteBrowser
        },
        dataPlane: {
          ...dataPlane.status(),
          navigation: dataPlaneNavigationStatus(cfg)
        },
        sessions: sessionManager.listSessions(),
        ...(siteIssues.length > 0 ? { siteIssues } : {})
      });
    },

    'GET /config': (_req, res) => {
      const cfg = pbConfig.loadConfig();
      json(res, 200, {
        ok: true,
        config: pbConfig.publicView(cfg, secrets),
        riskNotice: riskState(cfg),
        debug: debugInfo(cfg)
      });
    },

    'PUT /config': async (req, res) => {
      const body = await readBody(req, MAX_BODY_BYTES);
      const rawPatch = body && typeof body.config === 'object' && body.config !== null ? body.config : body;
      const previous = pbConfig.loadConfig();
      let next;
      try {
        next = pbConfig.saveConfig(rawPatch || {});
      } catch (err) {
        json(res, 400, {
          ok: false,
          error: 'invalid_config',
          code: 'invalid_config',
          message: err && err.message ? err.message : 'invalid config'
        });
        return;
      }
      applyConfigRuntime(next, previous, rawPatch);
      const current = pbConfig.loadConfig();
      json(res, 200, {
        ok: true,
        config: pbConfig.publicView(current, secrets),
        riskNotice: riskState(current),
        debug: debugInfo(current)
      });
    },

    'GET /sites': (_req, res) => {
      const siteIssues = pbConfig.loadSiteIssues();
      json(res, 200, {
        ok: true,
        sites: pbConfig.loadSites(),
        ...(siteIssues.length > 0 ? { siteIssues } : {})
      });
    },

    'POST /sites': async (req, res) => {
      const body = await readBody(req, MAX_BODY_BYTES);
      const input = body && typeof body.site === 'object' && body.site !== null ? body.site : body;
      try {
        const normalized = pbConfig.normalizeSite(input || {});
        if (normalized.upstreamProxyUrl && typeof egressGuard.checkUpstreamProxySync === 'function') {
          egressGuard.checkUpstreamProxySync(normalized.upstreamProxyUrl);
        }
        const site = pbConfig.upsertSite(normalized);
        json(res, 201, { ok: true, site });
      } catch (err) {
        throw Object.assign(err, { status: 400, code: err && err.code === 'upstream_proxy_blocked' ? 'upstream_proxy_blocked' : 'invalid_site' });
      }
    },

    'GET /presets': (_req, res) => {
      json(res, 200, { ok: true, presets: pbConfig.loadPresets() });
    },

    'POST /presets': async (req, res) => {
      const body = await readBody(req, MAX_BODY_BYTES);
      const input = body && typeof body.preset === 'object' && body.preset !== null ? body.preset : body;
      try {
        const preset = pbConfig.upsertPreset(input || {});
        json(res, 201, { ok: true, preset });
      } catch (err) {
        throw Object.assign(err, { status: 400, code: 'invalid_preset' });
      }
    },

    'GET /sessions': (_req, res) => {
      json(res, 200, { ok: true, sessions: sessionManager.listSessions() });
    },

    'POST /sessions': async (req, res) => {
      const cfg = pbConfig.loadConfig();
      if (!cfg.enabled) {
        json(res, 403, { ok: false, error: 'proxy_browser_disabled', code: 'proxy_browser_disabled' });
        return;
      }
      const body = await readBody(req, MAX_BODY_BYTES);
      if (!riskAcknowledged(cfg, body && body.riskNoticeAckVersion)) {
        json(res, 403, {
          ok: false,
          error: 'risk_notice_required',
          code: 'risk_notice_not_acknowledged',
          requiredVersion: RISK_NOTICE_VERSION
        });
        return;
      }
      let site;
      try {
        site = requireSite(body && body.siteId);
      } catch (err) {
        sendSessionError(res, err);
        return;
      }
      if (!site.enabled) {
        json(res, 403, { ok: false, error: 'site_disabled', code: 'site_disabled' });
        return;
      }
      let channel;
      try {
        channel = resolveRequestedChannel(site, body && body.overrideChannel);
      } catch (err) {
        sendSessionError(res, err);
        return;
      }
      sessionManager.setMaxSessions(effectiveMaxSessions(cfg));
      sessionManager.idleTimeoutMs = effectiveIdleTimeoutMs(cfg);
      try {
        const payload = await openSessionForSite(site, channel);
        json(res, 201, { ok: true, ...payload });
      } catch (err) {
        sendSessionError(res, err);
      }
    },

    'GET /': (_req, res) => serveUi(res),
    'GET /ui': (_req, res) => serveUi(res),
    'GET /ui/index.html': (_req, res) => serveUi(res)
  };

  function resolveDynamic(method, rawPath) {
    const pathname = rawPath.replace(/^\/_control(?=\/|$)/, '') || '/';

    if (pathname === '/previews' && method === 'POST') {
      return async (req, res) => {
        const cfg = pbConfig.loadConfig();
        if (!cfg.enabled) {
          json(res, 403, { ok: false, error: 'proxy_browser_disabled', code: 'proxy_browser_disabled' });
          return;
        }
        const body = await readBody(req, MAX_BODY_BYTES);
        if (!riskAcknowledged(cfg, body && body.riskNoticeAckVersion)) {
          json(res, 403, {
            ok: false,
            error: 'risk_notice_required',
            code: 'risk_notice_not_acknowledged',
            requiredVersion: RISK_NOTICE_VERSION
          });
          return;
        }
        let site;
        try {
          site = requireSite(body && body.siteId);
        } catch (err) {
          sendSessionError(res, err);
          return;
        }
        if (!site.enabled) {
          json(res, 403, { ok: false, error: 'site_disabled', code: 'site_disabled' });
          return;
        }
        sessionManager.setMaxSessions(effectiveMaxSessions(cfg));
        sessionManager.idleTimeoutMs = effectiveIdleTimeoutMs(cfg);
        try {
          const payload = await previewService.open(site);
          json(res, 201, { ok: true, ...payload });
        } catch (err) {
          sendSessionError(res, err);
        }
      };
    }

    let previewMatch = pathname.match(/^\/previews\/([^/]+)\/actions$/);
    if (previewMatch && method === 'POST') {
      return async (req, res) => {
        const cfg = pbConfig.loadConfig();
        if (!cfg.enabled) {
          json(res, 403, { ok: false, error: 'proxy_browser_disabled', code: 'proxy_browser_disabled' });
          return;
        }
        let previewId;
        try {
          previewId = decodePathSegment(previewMatch[1]);
        } catch (err) {
          sendSessionError(res, err);
          return;
        }
        const body = await readBody(req, MAX_BODY_BYTES);
        try {
          const result = await previewService.action(previewId, body);
          json(res, 200, { ok: true, ...result });
        } catch (err) {
          sendSessionError(res, err);
        }
      };
    }

    previewMatch = pathname.match(/^\/previews\/([^/]+)$/);
    if (previewMatch && method === 'DELETE') {
      return (_req, res) => {
        let previewId;
        try {
          previewId = decodePathSegment(previewMatch[1]);
        } catch (err) {
          sendSessionError(res, err);
          return;
        }
        try {
          const summary = previewService.close(previewId);
          json(res, 200, { ok: true, ...summary });
        } catch (err) {
          sendSessionError(res, err);
        }
      };
    }

    if (pathname === '/diagnostics/observed-hosts' && method === 'GET') {
      return (_req, res) => {
        const cfg = pbConfig.loadConfig();
        if (!debugEnabled(cfg)) {
          json(res, 403, { ok: false, error: 'debug_disabled', code: 'debug_disabled' });
          return;
        }
        const hosts = typeof sessionManager.getObservedExternalHosts === 'function'
          ? sessionManager.getObservedExternalHosts({})
          : [];
        json(res, 200, { ok: true, hosts });
      };
    }

    if (pathname === '/diagnostics' && method === 'GET') {
      return (req, res) => {
        const cfg = pbConfig.loadConfig();
        if (!debugEnabled(cfg)) {
          json(res, 403, { ok: false, error: 'debug_disabled', code: 'debug_disabled' });
          return;
        }
        json(res, 200, { ok: true, diagnostics: sessionManager.getDiagnostics({ limit: cfg.unrestrictedDebugMode ? 2000 : 200 }) });
      };
    }

    let hostAddMatch = pathname.match(/^\/sites\/([^/]+)\/allowed-hosts$/);
    if (hostAddMatch && method === 'POST') {
      return async (req, res) => {
        const siteId = decodePathSegment(hostAddMatch[1]);
        let existing;
        try {
          existing = requireSite(siteId);
        } catch (err) {
          sendSessionError(res, err);
          return;
        }
        const body = await readBody(req, MAX_BODY_BYTES);
        const rawList = Array.isArray(body && body.hosts)
          ? body.hosts
          : (body && body.host ? [body.host] : []);
        if (!rawList.length) {
          json(res, 400, { ok: false, error: 'host_required', message: 'host or hosts is required' });
          return;
        }
        try {
          const merged = [...(existing.allowedResourceHosts || []), ...rawList];
          const site = pbConfig.upsertSite({ ...existing, allowedResourceHosts: merged });
          const closedSessions = sessionManager.closeSessionsForSite(siteId, 'allowed_hosts_updated');
          for (const sid of closedSessions) {
            previewService.forgetSession(sid);
            if (typeof dataPlane.destroyRammerheadSession === 'function') dataPlane.destroyRammerheadSession(sid);
          }
          json(res, 200, { ok: true, site, closedSessions });
        } catch (err) {
          json(res, 400, { ok: false, error: 'invalid_host', message: err && err.message ? err.message : 'invalid host' });
        }
      };
    }

    let match = pathname.match(/^\/sites\/([^/]+)\/persistent-state$/);
    if (match && method === 'DELETE') {
      return async (_req, res) => {
        const siteId = decodePathSegment(match[1]);
        let normalizedId;
        try {
          normalizedId = pbConfig.normalizeSiteId(siteId);
        } catch (err) {
          json(res, 400, { ok: false, error: 'invalid_site_id', message: err.message });
          return;
        }
        let site = null;
        try { site = pbConfig.getSite(normalizedId); } catch { site = null; }
        const purge = sessionManager.purgePersistentState(normalizedId);
        for (const sid of (purge.closedSessions || [])) {
          previewService.forgetSession(sid);
          if (typeof dataPlane.destroyRammerheadSession === 'function') dataPlane.destroyRammerheadSession(sid);
        }
        let browser = null;
        if (site && site.channel === 'browser') {
          try {
            browser = await remoteBrowserAdapter.clearPersistentState(normalizedId);
          } catch (err) {
            sendSessionError(res, err);
            return;
          }
        }
        json(res, 200, {
          ok: true,
          siteId: normalizedId,
          removed: Boolean(purge.removed || (browser && browser.removed)),
          closedSessions: purge.closedSessions,
          proxy: purge,
          browser
        });
      };
    }

    match = pathname.match(/^\/sites\/([^/]+)$/);
    if (match) {
      const siteIdRaw = match[1];
      if (method === 'GET') {
        return (_req, res) => {
          const siteId = decodePathSegment(siteIdRaw);
          try {
            const site = requireSite(siteId);
            json(res, 200, { ok: true, site });
          } catch (err) {
            sendSessionError(res, err);
          }
        };
      }
      if (method === 'PUT' || method === 'PATCH') {
        return async (req, res) => {
          const siteId = decodePathSegment(siteIdRaw);
          const body = await readBody(req, MAX_BODY_BYTES);
          const input = body && typeof body.site === 'object' && body.site !== null ? body.site : body;
          let existing = null;
          try { existing = pbConfig.getSite(siteId); } catch { existing = null; }
          try {
            const normalized = pbConfig.normalizeSite({ ...(existing || {}), ...(input || {}), siteId });
            if (normalized.upstreamProxyUrl && typeof egressGuard.checkUpstreamProxySync === 'function') {
              egressGuard.checkUpstreamProxySync(normalized.upstreamProxyUrl);
            }
            const site = pbConfig.upsertSite(normalized);
            const policyChanged = existing && (
              existing.entryUrl !== site.entryUrl
              || existing.authority !== site.authority
              || existing.channel !== site.channel
              || existing.proxyEngine !== site.proxyEngine
              || existing.persistence !== site.persistence
              || existing.egressMode !== site.egressMode
              || existing.upstreamProxyUrl !== site.upstreamProxyUrl
              || existing.fingerprintPresetId !== site.fingerprintPresetId
              || existing.enabled !== site.enabled
              || JSON.stringify(existing.allowedResourceHosts) !== JSON.stringify(site.allowedResourceHosts)
            );
            const closedSessions = policyChanged
              ? sessionManager.closeSessionsForSite(siteId, 'site_policy_updated')
              : [];
            for (const sid of closedSessions) {
              previewService.forgetSession(sid);
              if (typeof dataPlane.destroyRammerheadSession === 'function') dataPlane.destroyRammerheadSession(sid);
            }
            json(res, 200, { ok: true, site, closedSessions });
          } catch (err) {
            const code = err && err.code === 'upstream_proxy_blocked' ? 'upstream_proxy_blocked' : 'invalid_site';
            json(res, 400, { ok: false, error: code, code, message: err.message });
          }
        };
      }
      if (method === 'DELETE') {
        return (_req, res) => {
          const siteId = decodePathSegment(siteIdRaw);
          let removed = false;
          try {
            removed = pbConfig.deleteSite(siteId);
          } catch (err) {
            json(res, 400, { ok: false, error: 'invalid_site_id', message: err.message });
            return;
          }
          if (!removed) {
            json(res, 404, { ok: false, error: 'site_not_found' });
            return;
          }
          const closedSessions = sessionManager.closeSessionsForSite(siteId, 'site_deleted');
          for (const sid of closedSessions) {
            previewService.forgetSession(sid);
            if (typeof dataPlane.destroyRammerheadSession === 'function') dataPlane.destroyRammerheadSession(sid);
          }
          json(res, 200, { ok: true, removed: true, siteId, closedSessions });
        };
      }
    }

    match = pathname.match(/^\/presets\/([^/]+)$/);
    if (match) {
      const presetIdRaw = match[1];
      if (method === 'PUT' || method === 'POST') {
        return async (req, res) => {
          const presetId = decodePathSegment(presetIdRaw);
          const body = await readBody(req, MAX_BODY_BYTES);
          const input = body && typeof body.preset === 'object' && body.preset !== null ? body.preset : body;
          const existing = pbConfig.loadPresets().find((item) => item.presetId === presetId) || null;
          try {
            const preset = pbConfig.upsertPreset({ ...(existing || {}), ...(input || {}), presetId });
            json(res, 200, { ok: true, preset });
          } catch (err) {
            json(res, 400, { ok: false, error: 'invalid_preset', message: err.message });
          }
        };
      }
      if (method === 'DELETE') {
        return (_req, res) => {
          let presetId;
          try {
            presetId = pbConfig.normalizeSiteId(decodePathSegment(presetIdRaw));
          } catch (err) {
            json(res, 400, { ok: false, error: 'invalid_preset_id', message: err.message });
            return;
          }
          if (presetId === pbConfig.DEFAULT_FINGERPRINT_PRESET.presetId) {
            json(res, 400, { ok: false, error: 'default_preset_required' });
            return;
          }
          const exists = pbConfig.loadPresets().some((item) => item.presetId === presetId);
          if (!exists) {
            json(res, 404, { ok: false, error: 'preset_not_found' });
            return;
          }
          const removed = pbConfig.deletePreset(presetId);
          json(res, removed ? 200 : 404, { ok: removed, presetId });
        };
      }
    }

    match = pathname.match(/^\/sessions\/([^/]+)\/switch-confirm$/);
    if (match && method === 'POST') {
      return async (req, res) => {
        const sessionId = decodePathSegment(match[1]);
        const cfg = pbConfig.loadConfig();
        if (!cfg.enabled) {
          json(res, 403, { ok: false, error: 'proxy_browser_disabled', code: 'proxy_browser_disabled' });
          return;
        }
        const body = await readBody(req, MAX_BODY_BYTES);
        const session = sessionManager.getSession(sessionId);
        if (!session) {
          json(res, 404, { ok: false, error: 'session_not_found', code: 'session_not_found' });
          return;
        }
        if (!riskAcknowledged(cfg, body && body.riskNoticeAckVersion)) {
          json(res, 403, {
            ok: false,
            error: 'risk_notice_required',
            code: 'risk_notice_not_acknowledged',
            requiredVersion: RISK_NOTICE_VERSION
          });
          return;
        }
        let targetSite;
        try {
          targetSite = requireSite(body && body.targetSiteId);
        } catch (err) {
          sendSessionError(res, err);
          return;
        }
        if (!targetSite.enabled) {
          json(res, 403, { ok: false, error: 'site_disabled', code: 'site_disabled' });
          return;
        }
        let channel;
        try {
          channel = resolveRequestedChannel(targetSite, body && body.overrideChannel);
        } catch (err) {
          sendSessionError(res, err);
          return;
        }
        let navigation = null;
        if (channel === 'proxy') {
          try {
            navigation = resolveProxyNavigation();
          } catch (err) {
            sendSessionError(res, err);
            return;
          }
        }
        try {
          sessionManager.closeSession(sessionId);
          previewService.forgetSession(sessionId);
          if (typeof dataPlane.destroyRammerheadSession === 'function') dataPlane.destroyRammerheadSession(sessionId);
        } catch { /* old context is always isolated */ }
        sessionManager.setMaxSessions(cfg.maxProxySessions);
        sessionManager.idleTimeoutMs = cfg.idleTimeoutMinutes * 60000;
        try {
          const payload = await openSessionForSite(targetSite, channel, navigation);
          json(res, 201, { ok: true, switchedFrom: sessionId, ...payload });
        } catch (err) {
          sendSessionError(res, err);
        }
      };
    }

    match = pathname.match(/^\/sessions\/([^/]+)\/diagnostics$/);
    if (match && method === 'GET') {
      return (_req, res) => {
        const cfg = pbConfig.loadConfig();
        if (!debugEnabled(cfg)) {
          json(res, 403, { ok: false, error: 'debug_disabled', code: 'debug_disabled' });
          return;
        }
        const sessionId = decodePathSegment(match[1]);
        if (!sessionManager.getSession(sessionId)) {
          json(res, 404, { ok: false, error: 'session_not_found', code: 'session_not_found' });
          return;
        }
        json(res, 200, {
          ok: true,
          sessionId,
          diagnostics: sessionManager.getDiagnostics({ sessionId, limit: 200 })
        });
      };
    }

    match = pathname.match(/^\/sessions\/([^/]+)$/);
    if (match) {
      const sessionIdRaw = match[1];
      if (method === 'GET') {
        return (_req, res) => {
          const sessionId = decodePathSegment(sessionIdRaw);
          const session = sessionManager.getSession(sessionId);
          if (!session) {
            json(res, 404, { ok: false, error: 'session_not_found', code: 'session_not_found' });
            return;
          }
          json(res, 200, { ok: true, session: sessionManager.publicSession(session) });
        };
      }
      if (method === 'DELETE') {
        return (_req, res) => {
          const sessionId = decodePathSegment(sessionIdRaw);
          const closed = sessionManager.closeSession(sessionId);
          previewService.forgetSession(sessionId);
          if (typeof dataPlane.destroyRammerheadSession === 'function') dataPlane.destroyRammerheadSession(sessionId);
          json(res, 200, {
            ok: true,
            sessionId,
            closed: true,
            state: closed ? closed.state : 'closed'
          });
        };
      }
    }

    const exact = `${method} ${pathname}`;
    return routes[exact] || null;
  }

  const authorized = createAuthorizer({
    getBridgeToken: () => pbConfig.loadSecrets().bridgeToken,
    getInternalSecret: () => internalSecret,
    bridgeTokenHeader: 'x-proxy-browser-bridge-token',
    internalSecretHeader: 'x-lwt-internal-secret'
  });

  const { server: controlServer } = createBridgeServer({
    routes,
    resolve: resolveDynamic,
    authorized,
    publicPaths: ['/health', '/_control/health'],
    maxBodyBytes: MAX_BODY_BYTES
  });

  let started = false;

  function controlAddress() {
    const addr = controlServer.address();
    if (!addr || typeof addr === 'string') {
      return { host: controlHost, port: controlPort, origin: `http://${controlHost}:${controlPort}` };
    }
    return { host: addr.address, port: addr.port, origin: `http://${addr.address}:${addr.port}` };
  }

  function dataAddress() {
    return dataPlane.address();
  }

  async function start() {
    if (started) return { control: controlAddress(), data: dataAddress() };
    const dataAddr = await dataPlane.start();
    if (dataAddr && Number.isInteger(dataAddr.port) && dataAddr.port > 0) {
      egressGuard.blockedLoopbackPorts.add(dataAddr.port);
    }
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        controlServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        controlServer.removeListener('error', onError);
        resolve();
      };
      controlServer.once('error', onError);
      controlServer.once('listening', onListening);
      controlServer.listen(controlPort, controlHost);
    });
    const boundControl = controlAddress();
    if (boundControl.port > 0) egressGuard.blockedLoopbackPorts.add(boundControl.port);
    started = true;
    return { control: boundControl, data: dataAddress() };
  }

  async function stop() {
    try { previewService.stop(); } catch { /* best effort */ }
    try { sessionManager.stop(); } catch { /* best effort */ }
    await Promise.all([
      new Promise((resolve) => {
        if (!controlServer.listening) return resolve();
        controlServer.close(() => resolve());
        if (typeof controlServer.closeAllConnections === 'function') {
          try { controlServer.closeAllConnections(); } catch { /* best effort */ }
        }
        return undefined;
      }),
      (async () => {
        try { await dataPlane.stop(); } catch { /* best effort */ }
      })()
    ]);
    started = false;
  }

  return {
    controlServer,
    dataPlane,
    sessionManager,
    egressGuard,
    previewService,
    rammerheadAdapter,
    remoteBrowserAdapter,
    logs,
    routes,
    start,
    stop,
    controlAddress,
    dataAddress,
    config: {
      controlHost,
      controlPort,
      dataHost,
      dataPort,
      volumeDir,
      riskNoticeVersion: RISK_NOTICE_VERSION
    }
  };
}

/** Create and start a Proxy Browser app; returns the running app instance. */
async function startApp(opts) {
  const app = createApp(opts);
  await app.start();
  return app;
}

if (require.main === module) {
  const app = createApp({});
  const shutdown = () => {
    app.stop().catch(() => {}).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, shutdown);
  }
  process.on('unhandledRejection', (err) => {
    process.stderr.write(`[proxy-browser] unhandled rejection: ${err && err.message ? err.message : 'unknown'}\n`);
  });
  process.on('uncaughtException', (err) => {
    process.stderr.write(`[proxy-browser] uncaught exception: ${err && err.message ? err.message : 'unknown'}\n`);
  });
  app.start().then(({ control, data }) => {
    process.stdout.write(`[proxy-browser] control=${control.origin} data=${data.origin}\n`);
  }).catch((err) => {
    process.stderr.write(`[proxy-browser] boot failed: ${err && err.message ? err.message : 'unknown'}\n`);
    process.exit(1);
  });
}

module.exports = {
  RISK_NOTICE_VERSION,
  createApp,
  startApp,
  serveUi,
  buildNavigationUrl,
  EgressError,
  SessionError,
  RemoteBrowserError
};
