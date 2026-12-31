'use strict';

/**
 * reference-rag Control Plane & Data Plane Bridge (Scheme A).
 * - Liveness (/health) is pure in-memory (<5ms) so indexing never causes flapping.
 * - Control APIs manage FSM lifecycle, config/secrets, hardware probe & RAG invoke.
 * - All other routes proxy to upstream ReferenceRAG WebHost with auth injection
 *   and subpath rewrite; when not running, redirects to /_control/ console.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const configStore = require('./config');
const { STATES, LifecycleFsm } = require('./fsm');
const { createAdapter } = require('./adapters');
const { createAuthStrategy, maskSecretsObject } = require('./strategies/auth');
const { detectHardwareProfile } = require('./strategies/hardware');
const { proxyHttpRequest, proxyWebSocketUpgrade } = require('./strategies/proxy-rewrite');

const serverLib = resolveLib('server');

const PORT = Number.parseInt(process.env.PORT || '18126', 10);
const WEB_PORT = Number.parseInt(process.env.REFERENCERAG_WEB_PORT || '18127', 10);
const HOST = '127.0.0.1';
const VOLUME_DIR = configStore.getVolumeDir();

const fsm = new LifecycleFsm({ initialState: STATES.STOPPED });
let activeAdapter = null;
let healthTimer = null;

function getConfigAndSecrets() {
  return {
    config: configStore.loadConfig(VOLUME_DIR),
    secrets: configStore.loadSecrets(VOLUME_DIR)
  };
}

function ensureAdapter(config) {
  if (!activeAdapter || activeAdapter.name !== config.mode) {
    activeAdapter = createAdapter(config.mode, { volumeDir: VOLUME_DIR, webPort: WEB_PORT });
  }
  return activeAdapter;
}

let starting = null;
let stopping = null;
let generation = 0;

function startRuntime() {
  if (stopping) return Promise.resolve({ ok: false, error: 'RR 正在停止', fsm: fsm.snapshot() });
  if (starting) return starting;
  if ([STATES.HEALTHY, STATES.DEGRADED].includes(fsm.state)) {
    return Promise.resolve({ ok: true, endpoint: activeAdapter.getEndpoint(), fsm: fsm.snapshot() });
  }
  if (!fsm.canTransition('START_REQUESTED') && !fsm.canTransition('MANUAL_RETRY')) {
    return Promise.resolve({ ok: false, error: '请先停止当前实例', fsm: fsm.snapshot() });
  }
  starting = startGeneration(++generation).finally(() => { starting = null; });
  return starting;
}

async function startGeneration(id) {
  const { config, secrets } = getConfigAndSecrets();
  const adapter = ensureAdapter(config);
  const cancelled = () => ({ ok: false, error: '启动已取消', fsm: fsm.snapshot() });
  fsm.dispatch(fsm.canTransition('START_REQUESTED') ? 'START_REQUESTED' : 'MANUAL_RETRY');
  try {
    const probed = await adapter.probe(config);
    if (id !== generation) return cancelled();
    if (!probed.ok) throw new Error(probed.error);
    fsm.dispatch('BINARY_READY');
    const started = await adapter.start(config, secrets);
    const deadline = Date.now() + config.startupGraceMs;
    while (id === generation) {
      const health = await adapter.healthCheck(config);
      if (id !== generation) return cancelled();
      if (health.ok) {
        fsm.dispatch('READY_PROBE_OK');
        return { ok: true, ...started, fsm: fsm.snapshot() };
      }
      if (health.fatal) throw new Error(health.error);
      if (Date.now() >= deadline) {
        fsm.dispatch('GRACE_TIMEOUT', { error: health.error || 'RR 启动超时' });
        if (fsm.shouldTripCircuitBreaker()) fsm.dispatch('MAX_CIRCUIT_TRIPS');
        return { ok: false, error: fsm.lastError, fsm: fsm.snapshot() };
      }
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    return cancelled();
  } catch (err) {
    if (id !== generation) return cancelled();
    fsm.dispatch(fsm.state === STATES.PROBING ? 'PROBE_FATAL' : 'EARLY_CRASH', { error: err.message });
    if (fsm.shouldTripCircuitBreaker() && fsm.canTransition('MAX_CIRCUIT_TRIPS')) {
      fsm.dispatch('MAX_CIRCUIT_TRIPS', { error: err.message });
    }
    return { ok: false, error: err.message, fsm: fsm.snapshot() };
  }
}

function stopRuntime() {
  if (stopping) return stopping;
  generation++;
  if (fsm.canTransition('STOP_REQUESTED')) fsm.dispatch('STOP_REQUESTED');
  // An outstanding adapter.start may still create its child. Join it before stop.
  stopping = Promise.resolve(starting).then(async () => {
    if (activeAdapter) await activeAdapter.stop();
    if (fsm.canTransition('PROCESS_EXITED')) fsm.dispatch('PROCESS_EXITED');
    return { ok: true, fsm: fsm.snapshot() };
  }).finally(() => { stopping = null; });
  return stopping;
}

function startHealthMonitor() {
  if (healthTimer) return;
  let recoveryFailures = 0;
  async function check() {
    const id = generation;
    try {
      if (![STATES.HEALTHY, STATES.DEGRADED, STATES.RECOVERING].includes(fsm.state) || !activeAdapter) return;
      const { config } = getConfigAndSecrets();
      const res = await activeAdapter.healthCheck(config);
      if (id !== generation) return;
      // Retry only the readiness check. Indexing pressure must never trigger a restart.
      if (fsm.state === STATES.RECOVERING) {
        if (res.ok) fsm.dispatch('READY_PROBE_OK');
        else recoveryFailures++;
      } else {
        recoveryFailures = 0;
        fsm.recordLivenessResult(res.ok, res.error || '');
      }
    } catch (err) {
      if (id === generation) fsm.recordLivenessResult(false, err.message);
    } finally {
      const delay = fsm.state === STATES.RECOVERING
        ? Math.min(60000, 10000 * 2 ** Math.min(3, recoveryFailures)) + fsm.computeNextBackoffMs()
        : 10000;
      healthTimer = setTimeout(check, delay);
      healthTimer.unref();
    }
  }
  healthTimer = setTimeout(check, 10000);
  healthTimer.unref();
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`Invalid JSON: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function serveConsoleUi(_req, res) {
  const uiPath = path.join(__dirname, '..', 'ui', 'index.html');
  const html = fs.readFileSync(uiPath, 'utf8');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

async function handleRequest(req, res) {
  const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();

  // 1. Pure in-memory liveness probe (anti-flapping: never blocks on indexing)
  if (method === 'GET' && pathname === '/health') {
    return serverLib.json(res, 200, {
      ok: true,
      service: 'reference-rag',
      version: '1.0.0',
      state: fsm.state,
      ready: [STATES.HEALTHY, STATES.DEGRADED].includes(fsm.state),
      uptimeSeconds: Math.round(process.uptime())
    });
  }

  // 2. Control Plane APIs
  if (method === 'GET' && (pathname === '/status' || pathname === '/_control/status')) {
    const { config, secrets } = getConfigAndSecrets();
    return serverLib.json(res, 200, {
      ok: true,
      service: 'reference-rag',
      mode: config.mode,
      fsm: fsm.snapshot(),
      endpoint: activeAdapter ? activeAdapter.getEndpoint() : '',
      hasApiKey: Boolean(secrets.upstreamApiKey || secrets.remoteEmbeddingApiKey)
    });
  }

  if (method === 'GET' && (pathname === '/config/get' || pathname === '/_control/config/get')) {
    const { config, secrets } = getConfigAndSecrets();
    return serverLib.json(res, 200, {
      ok: true,
      config,
      secrets: maskSecretsObject(secrets)
    });
  }

  if (method === 'POST' && (pathname === '/config/set' || pathname === '/_control/config/set')) {
    try {
      const body = await readJsonBody(req);
      const patch = body.config || body;
      const current = configStore.loadConfig(VOLUME_DIR);
      const changesTarget = ['mode', 'externalUrl', 'embeddedBinaryPath', 'dockerImageTag']
        .some(key => key in patch && patch[key] !== current[key]);
      if (changesTarget && (starting || stopping || ![STATES.STOPPED, STATES.UNCONFIGURED].includes(fsm.state))) {
        return serverLib.json(res, 409, { ok: false, error: '切换运行目标前请先停止当前 RR 实例' });
      }
      const nextConfig = configStore.saveConfig(patch, VOLUME_DIR);
      const nextSecrets = body.secrets ? configStore.saveSecrets(body.secrets, VOLUME_DIR) : configStore.loadSecrets(VOLUME_DIR);
      return serverLib.json(res, 200, {
        ok: true,
        config: nextConfig,
        secrets: maskSecretsObject(nextSecrets)
      });
    } catch (err) {
      return serverLib.json(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && (pathname === '/start' || pathname === '/_control/start')) {
    const result = await startRuntime();
    return serverLib.json(res, result.ok ? 200 : 503, result);
  }

  if (method === 'POST' && (pathname === '/stop' || pathname === '/_control/stop')) {
    const result = await stopRuntime();
    return serverLib.json(res, 200, result);
  }

  if (method === 'POST' && (pathname === '/restart' || pathname === '/_control/restart')) {
    await stopRuntime();
    const result = await startRuntime();
    return serverLib.json(res, result.ok ? 200 : 503, result);
  }

  if (method === 'GET' && (pathname === '/probe-hardware' || pathname === '/_control/probe-hardware')) {
    const { config } = getConfigAndSecrets();
    return serverLib.json(res, 200, {
      ok: true,
      hardware: detectHardwareProfile(config.hardwareProfile)
    });
  }

  if (method === 'GET' && pathname === '/_control/logs') {
    const logs = activeAdapter ? await Promise.resolve(activeAdapter.getLogs(80)) : [];
    return serverLib.json(res, 200, { ok: true, logs });
  }

async function upstreamJsonRequest(upstreamBase, method, reqPath, authStrategy, secrets, bodyObj, timeoutMs = 15000) {
  const target = new URL(reqPath, upstreamBase);
  const headers = {};
  if (authStrategy && typeof authStrategy.applyHeaders === 'function') {
    authStrategy.applyHeaders(headers, secrets || {});
  } else if (secrets && secrets.upstreamApiKey) {
    headers['x-api-key'] = secrets.upstreamApiKey;
  }
  const payload = bodyObj != null ? JSON.stringify(bodyObj) : null;
  if (payload != null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }
  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? require('https') : http;
    const req = client.request(target, { method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total <= 512 * 1024) chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null;
        }
        resolve({ status: res.statusCode || 0, data: parsed, raw });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('upstream timeout'));
    });
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

function normalizeRagHit(rawHit, maxChunkChars) {
  const ref = rawHit && typeof rawHit.citationRef === 'object' && rawHit.citationRef ? rawHit.citationRef : {};
  const id = String(rawHit.id || rawHit.Id || ref.chunkId || ref.documentId || '');
  const kbId = String(rawHit.kbId || rawHit.knowledgeBaseId || rawHit.KnowledgeBaseId || ref.knowledgeBaseId || '');
  const kbName = String(rawHit.kbName || rawHit.knowledgeBaseName || rawHit.KnowledgeBaseName || '');
  const title = String(rawHit.title || rawHit.Title || rawHit.documentTitle || rawHit.DocumentTitle || rawHit.sourceKey || '');
  const sourceKey = String(rawHit.sourceKey || rawHit.SourceKey || ref.sourceKey || rawHit.filePath || rawHit.FilePath || title);
  const section = String(rawHit.section || rawHit.Section || (rawHit.startLine ? `L${rawHit.startLine}-${rawHit.endLine || rawHit.startLine}` : ''));
  let content = String(rawHit.content || rawHit.Content || rawHit.excerpt || rawHit.Excerpt || rawHit.snippet || rawHit.Snippet || '').trim();
  const limit = Number.isFinite(maxChunkChars) && maxChunkChars > 0 ? Math.min(maxChunkChars, 2000) : 600;
  if (content.length > limit) {
    content = content.slice(0, limit) + '…';
  }
  const scoreNum = Number(rawHit.score ?? rawHit.Score ?? rawHit.relevanceScore ?? rawHit.RelevanceScore ?? 0);
  return {
    id,
    kbId,
    kbName,
    title,
    sourceKey,
    section,
    content,
    score: Number.isFinite(scoreNum) ? scoreNum : 0
  };
}

async function handleRagSources(req, res, upstream, authStrategy, secrets) {
  try {
    const resp = await upstreamJsonRequest(upstream, 'GET', '/api/knowledge-bases', authStrategy, secrets, null, 10000);
    if (resp.status >= 200 && resp.status < 300 && Array.isArray(resp.data)) {
      const sources = resp.data
        .filter((kb) => kb && kb.Enabled !== false && kb.enabled !== false)
        .map((kb) => ({
          id: String(kb.Id || kb.id || ''),
          name: String(kb.Name || kb.name || ''),
          description: String(kb.Description || kb.description || ''),
          type: (kb.IsBookshelf || kb.isBookshelf) ? 'bookshelf' : 'knowledge_base',
          isBookshelf: Boolean(kb.IsBookshelf || kb.isBookshelf),
          mode: String(kb.Mode || kb.mode || 'Hybrid'),
          enabled: kb.Enabled !== false && kb.enabled !== false
        }))
        .filter((s) => s.id);
      return serverLib.json(res, 200, { ok: true, sources });
    }
    return serverLib.json(res, resp.status || 502, {
      ok: false,
      error: `upstream /api/knowledge-bases returned ${resp.status}`
    });
  } catch (err) {
    return serverLib.json(res, 502, { ok: false, error: err.message });
  }
}

async function handleRagSearch(req, res, upstream, authStrategy, secrets, config) {
  const startedAt = Date.now();
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return serverLib.json(res, 400, { ok: false, error: `invalid json body: ${err.message}` });
  }
  const query = String(body.query || '').trim();
  if (!query) {
    return serverLib.json(res, 400, { ok: false, error: 'query is required' });
  }
  const topK = Math.max(1, Math.min(20, Number(body.topK) || 5));
  const mode = String(body.mode || 'hybrid');
  const scoreThreshold = Number.isFinite(Number(body.scoreThreshold)) ? Number(body.scoreThreshold) : 0;
  const maxChunkChars = Number.isFinite(Number(body.maxChunkChars)) ? Number(body.maxChunkChars) : 600;
  const kbIds = Array.isArray(body.kbIds) ? body.kbIds.map(String).filter(Boolean) : [];
  const excludeSet = new Set(Array.isArray(body.excludeSourceKeys) ? body.excludeSourceKeys.map(String).filter(Boolean) : []);

  let engine = mode;
  let degraded = fsm.state === STATES.DEGRADED;
  let rawHits = null;

  if (!degraded) {
    try {
      const searchPayload = {
        query,
        mode,
        topK,
        allowDegrade: true
      };
      if (kbIds.length > 0) searchPayload.knowledgeBaseIds = kbIds;
      const resp = await upstreamJsonRequest(upstream, 'POST', '/api/knowledge-base-search', authStrategy, secrets, searchPayload, 15000);
      if (resp.status >= 200 && resp.status < 300 && resp.data && Array.isArray(resp.data.hits)) {
        rawHits = resp.data.hits;
        if (resp.data.completeness && resp.data.completeness !== 'complete' && resp.data.completeness !== 'full') {
          degraded = false;
        }
      }
    } catch {
      rawHits = null;
    }
  }

  // Fallback to BM25Index search when degraded or primary search failed
  if (rawHits === null && !kbIds.length && (config.enableBm25Fallback !== false)) {
    try {
      const qs = new URLSearchParams({ query, topK: String(topK) });
      const bm25Resp = await upstreamJsonRequest(upstream, 'GET', `/api/BM25Index/search?${qs.toString()}`, authStrategy, secrets, null, 10000);
      if (bm25Resp.status >= 200 && bm25Resp.status < 300 && bm25Resp.data) {
        const list = Array.isArray(bm25Resp.data.Results) ? bm25Resp.data.Results
          : (Array.isArray(bm25Resp.data.results) ? bm25Resp.data.results : []);
        rawHits = list;
        engine = 'bm25';
        degraded = true;
      }
    } catch (err) {
      return serverLib.json(res, 502, { ok: false, error: `search failed: ${err.message}` });
    }
  }

  if (rawHits === null) {
    return serverLib.json(res, 502, { ok: false, error: 'upstream search unavailable' });
  }

  const hits = rawHits
    .map((h) => normalizeRagHit(h, maxChunkChars))
    .filter((h) => !kbIds.length || kbIds.includes(h.kbId))
    .filter((h) => h.content || h.title)
    .filter((h) => !excludeSet.has(h.sourceKey))
    .filter((h) => (scoreThreshold > 0 && h.score > 0 ? h.score >= scoreThreshold : true))
    .slice(0, topK);

  return serverLib.json(res, 200, {
    ok: true,
    engine,
    degraded,
    tookMs: Date.now() - startedAt,
    hits
  });
}

  // Cross-plugin /api/Plugins/Invoke operations: rag/search, rag/chat, rag/sources
  if (
    (method === 'POST' && (pathname === '/rag/search' || pathname === '/_control/rag/search'))
    || (method === 'POST' && (pathname === '/rag/chat' || pathname === '/_control/rag/chat'))
    || (method === 'GET' && (pathname === '/rag/sources' || pathname === '/_control/rag/sources'))
  ) {
    const { config, secrets } = getConfigAndSecrets();
    const upstream = activeAdapter ? activeAdapter.getEndpoint() : '';
    if (!upstream || (fsm.state !== STATES.HEALTHY && fsm.state !== STATES.DEGRADED)) {
      return serverLib.json(res, 503, {
        ok: false,
        state: fsm.state,
        error: 'ReferenceRAG 运行时未就绪，无法执行检索/对话互调'
      });
    }
    const authStrategy = createAuthStrategy(config.authStrategy);
    if (method === 'GET' && (pathname === '/rag/sources' || pathname === '/_control/rag/sources')) {
      return handleRagSources(req, res, upstream, authStrategy, secrets);
    }
    if (method === 'POST' && (pathname === '/rag/search' || pathname === '/_control/rag/search')) {
      return handleRagSearch(req, res, upstream, authStrategy, secrets, config);
    }
    req.url = '/api/ai/query' + (urlObj.search || '');
    return proxyHttpRequest(req, res, upstream, authStrategy, secrets, { timeoutMs: 60000 });
  }

  if (method === 'GET' && (pathname === '/_control' || pathname === '/_control/' || pathname === '/ui' || pathname === '/ui/')) {
    return serveConsoleUi(req, res);
  }

  // 3. Data Plane: reverse proxy to upstream ReferenceRAG WebHost
  const { config, secrets } = getConfigAndSecrets();
  const upstream = activeAdapter ? activeAdapter.getEndpoint() : '';
  if (!upstream || (fsm.state !== STATES.HEALTHY && fsm.state !== STATES.DEGRADED)) {
    if (pathname === '/' || pathname === '') {
      return serveConsoleUi(req, res);
    }
    return serverLib.json(res, 503, {
      ok: false,
      state: fsm.state,
      error: 'ReferenceRAG 运行时未就绪，请先在控制台启动服务'
    });
  }

  const authStrategy = createAuthStrategy(config.authStrategy);
  return proxyHttpRequest(req, res, upstream, authStrategy, secrets);
}

function createBridgeServer() {
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        serverLib.json(res, 500, { ok: false, error: err.message });
      }
    });
  });
  server.on('upgrade', (req, socket, head) => {
    const { config, secrets } = getConfigAndSecrets();
    const upstream = activeAdapter ? activeAdapter.getEndpoint() : '';
    if (!upstream || (fsm.state !== STATES.HEALTHY && fsm.state !== STATES.DEGRADED)) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const authStrategy = createAuthStrategy(config.authStrategy);
    proxyWebSocketUpgrade(req, socket, head, upstream, authStrategy, secrets);
  });
  return server;
}

if (require.main === module) {
  const server = createBridgeServer();
  startHealthMonitor();
  server.listen(PORT, HOST, () => {
    console.log(`[reference-rag] bridge listening on http://${HOST}:${PORT} (mode=scheme-a)`);
  });

  const shutdown = async () => {
    await stopRuntime();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createBridgeServer, fsm, startRuntime, stopRuntime };
