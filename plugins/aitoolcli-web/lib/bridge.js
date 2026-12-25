'use strict';

/**
 * aitoolcli-web bridge: platform-session gated status page and constrained
 * task control plane that delegates to the sibling agents-hub.
 *
 * No runtime install, no host supervision and no raw reverse proxy to the
 * AITool ServiceHost: hub owns all of that and exposes the sealed endpoints
 * /agents/aitoolcli/runtime, /runtime/ensure, /run, /jobs/{id}, /service/providers.
 */

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const hub = require('./hub');

const serverLib = resolveLib('server');
const PORT = Number.parseInt(process.env.PORT || '18101', 10);
const HOST = '127.0.0.1';
const SERVICE_HOST_URL = (process.env.AITOOL_SERVICE_URL || 'http://127.0.0.1:5000').replace(/\/+$/, '');
const MAX_PROMPT = 100000;
const MAX_TIMEOUT_SECONDS = 3600;

/** Per-user job ownership map, bounded to avoid unbounded memory growth. */
const jobOwners = new Map();
function rememberOwner(jobId, userName) {
  jobOwners.set(jobId, userName);
  while (jobOwners.size > 500) jobOwners.delete(jobOwners.keys().next().value);
}

/** Verify the browser session against the host's authenticated /api/Auth/Check. */
function verifyHostSession(req) {
  const cookie = (req.headers.cookie || '').toString();
  const base = (process.env.LWT_HOST_INTERNAL_URL || '').trim();
  if (!base) return Promise.resolve(null);
  return new Promise((resolve) => {
    const target = new URL('/api/Auth/Check', base);
    const out = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname,
      method: 'GET',
      timeout: 3000,
      headers: {
        Accept: 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(process.env.LWT_INTERNAL_SECRET ? { 'X-LWT-Internal-Secret': process.env.LWT_INTERNAL_SECRET } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const name = typeof data.userName === 'string' ? data.userName.trim() : '';
          resolve(name ? { userName: name } : null);
        } catch { resolve(null); }
      });
    });
    out.on('timeout', () => { out.destroy(); resolve(null); });
    out.on('error', () => resolve(null));
    out.end();
  });
}

function send(res, status, body) {
  return serverLib.json(res, status, body);
}

function validateRunBody(body) {
  if (!body || typeof body !== 'object') return { error: '请求体必须是 JSON 对象' };
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return { error: 'prompt 不能为空' };
  if (prompt.length > MAX_PROMPT) return { error: 'prompt 过长' };
  const workspace = typeof body.workspace === 'string' ? body.workspace.trim() : '';
  if (!workspace) return { error: 'workspace 必须是指定工作区根下的绝对路径' };
  if (!workspace.startsWith('/') || workspace.includes('..')) return { error: 'workspace 非法' };
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (model && (model.includes(' ') || model.split('/').length !== 2 || model.startsWith('/') || model.endsWith('/'))) {
    return { error: 'model 必须为 providerId/modelId' };
  }
  let timeoutSeconds;
  if (body.timeoutSeconds !== undefined && body.timeoutSeconds !== null) {
    const parsed = Number(body.timeoutSeconds);
    if (!Number.isInteger(parsed) || parsed <= 0) return { error: 'timeoutSeconds 非法' };
    timeoutSeconds = Math.min(parsed, MAX_TIMEOUT_SECONDS);
  }
  let approvalPolicy;
  if (body.approvalPolicy !== undefined && body.approvalPolicy !== '') {
    if (!['Default', 'ApprovalRequired', 'Assisted', 'Plan', 'ReadOnly'].includes(body.approvalPolicy)) return { error: 'approvalPolicy 不支持' };
    approvalPolicy = body.approvalPolicy;
  }
  // Only fixed fields are forwarded; unknown keys (extraArgs, endpoint, token...) are dropped.
  const payload = { prompt, workspace, output: 'jsonl' };
  if (model) payload.model = model;
  if (timeoutSeconds) payload.timeoutSeconds = timeoutSeconds;
  if (approvalPolicy) payload.approvalPolicy = approvalPolicy;
  return { payload };
}

function buildRoutes(authorize) {
  const statusHtmlPath = path.join(__dirname, '..', 'ui', 'status.html');
  const serveStatusPage = (_req, res) => {
    const html = fs.readFileSync(statusHtmlPath, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  };
  return {
    'GET /_status': serveStatusPage,
    'GET /health': (_req, res) => send(res, 200, { ok: true, service: 'aitoolcli-web', version: '1.0.0', uptimeSeconds: Math.round(process.uptime()) }),
    'GET /status': async (req, res, user) => {
      const [rt, providers, cfg] = await Promise.all([
        hub.hubRequest('GET', '/agents/aitoolcli/runtime'),
        hub.hubRequest('GET', '/agents/aitoolcli/service/providers').catch((err) => ({ status: 0, body: { ok: false, code: err.code || 'HUB_UNAVAILABLE' } })),
        hub.hubRequest('GET', '/config').catch(() => ({ status: 0, body: {} }))
      ]);
      const runtime = rt.status >= 200 && rt.status < 300 && rt.body && rt.body.runtime ? rt.body.runtime : null;
      const settings = cfg.body && cfg.body.settings ? cfg.body.settings : {};
      send(res, 200, {
        ok: true,
        user: { userName: user.userName },
        runtime,
        hub: { ok: rt.status >= 200 && rt.status < 300, status: rt.status, code: rt.body && rt.body.code },
        providers: { ok: providers.status === 200, items: (providers.body && providers.body.items) || [], code: providers.body && providers.body.code },
        config: {
          allowWrites: Boolean(settings.allowWrites),
          aitoolWorkspaceRoot: settings.aitoolWorkspaceRoot || '/data/lwt/works',
          aitoolEndpoint: settings.aitoolEndpoint || 'http://127.0.0.1:5000/'
        }
      });
    },
    'POST /start': async (_req, res) => {
      const r = await hub.hubRequest('POST', '/agents/aitoolcli/runtime/ensure', { confirm: true }, 45000);
      const ok = r.status === 200 && r.body && r.body.ok;
      send(res, ok ? 200 : (r.status || 409), ok ? r.body : { ok: false, code: (r.body && r.body.code) || 'AITOOL_HOST_UNAVAILABLE', error: (r.body && r.body.error) || '无法确保共享 ServiceHost 就绪' });
    },
    'POST /stop': async (_req, res) => {
      // The shared ServiceHost is owned by agents-hub; this plugin must never stop it.
      send(res, 409, { ok: false, code: 'HOST_NOT_OWNED', error: '共享 AITool ServiceHost 由 agents-hub 管理，Web 入口不停止共享宿主' });
    },
    'POST /restart': async (_req, res) => {
      send(res, 409, { ok: false, code: 'HOST_NOT_OWNED', error: '共享 AITool ServiceHost 由 agents-hub 管理，Web 入口不重启共享宿主' });
    },
    'POST /agent/run': async (req, res, user) => {
      if (process.env.AITOOL_CLI_CHILD === '1') {
        return send(res, 409, { ok: false, code: 'RECURSIVE_INVOCATION', error: '检测到 AITOOL_CLI_CHILD=1，拒绝递归任务提交' });
      }
      const body = await serverLib.readBody(req, 256 * 1024);
      const checked = validateRunBody(body);
      if (checked.error) return send(res, 400, { ok: false, code: 'INVALID_RUN_REQUEST', error: checked.error });
      const r = await hub.hubRequest('POST', '/agents/aitoolcli/run', checked.payload);
      if (r.status === 202 && r.body && r.body.jobId) {
        rememberOwner(r.body.jobId, user.userName);
        return send(res, 202, { ok: true, jobId: r.body.jobId, user: user.userName });
      }
      const code = (r.body && r.body.code) || 'AITOOL_RUN_REJECTED';
      const status = r.status >= 400 && r.status < 500 ? r.status : 502;
      send(res, status, { ok: false, code, error: (r.body && r.body.error) || '任务提交失败' });
    },
    'POST /agent/run/validate': async (req, res) => {
      const body = await serverLib.readBody(req, 256 * 1024);
      const checked = validateRunBody(body);
      send(res, checked.error ? 400 : 200, checked.error ? { ok: false, code: 'INVALID_RUN_REQUEST', error: checked.error } : { ok: true, payload: { fields: Object.keys(checked.payload) } });
    }
  };
}

function resolveDynamicRoute(method, urlPath) {
  const job = /^\/agent\/run\/([A-Za-z0-9._-]+)(\/cancel)?$/.exec(urlPath);
  if (job) {
    const id = job[1];
    if (job[2] && method === 'POST') {
      return async (_req, res, user) => {
        if (jobOwners.get(id) !== user.userName) return send(res, 403, { ok: false, code: 'JOB_FORBIDDEN', error: '任务不属于当前用户' });
        const r = await hub.hubRequest('POST', `/jobs/${encodeURIComponent(id)}/cancel`, {});
        if (r.status === 404) return send(res, 404, { ok: false, code: 'JOB_NOT_FOUND', error: '任务不存在' });
        if (r.status !== 200) return send(res, 502, { ok: false, code: 'HUB_CANCEL_FAILED', error: (r.body && r.body.error) || '取消失败' });
        rememberOwner(id, user.userName);
        send(res, 200, { ok: true, jobId: id, cancelled: true });
      };
    }
    if (method === 'GET') {
      return async (_req, res, user) => {
        if (jobOwners.get(id) !== user.userName) return send(res, 403, { ok: false, code: 'JOB_FORBIDDEN', error: '任务不属于当前用户' });
        const r = await hub.hubRequest('GET', `/jobs/${encodeURIComponent(id)}`);
        if (r.status === 404) return send(res, 404, { ok: false, code: 'JOB_NOT_FOUND', error: '任务不存在' });
        if (r.status !== 200) return send(res, 502, { ok: false, code: 'HUB_JOB_FAILED', error: (r.body && r.body.error) || '查询失败' });
        const j = r.body.job || {};
        send(res, 200, {
          ok: true, jobId: id, state: j.state, percent: j.percent, message: j.message,
          error: j.error || null, result: j.result || null, startedAt: j.startedAt, finishedAt: j.finishedAt || null
        });
      };
    }
  }
  return null;
}

const SUBPATH_BOOT_SCRIPT = `<script>(function(){try{var u=new URL(location.href);if(!u.searchParams.get('serviceUrl')){var b=u.origin+u.pathname.replace(/\\/index\\.html$/,'/').replace(/\\/?$/,'/');u.searchParams.set('serviceUrl',b);history.replaceState(null,'',u.pathname+u.search+u.hash);}}catch(e){}})();</script>`;

function proxyToServiceHost(req, res) {
  return new Promise((resolve) => {
    const target = new URL(req.url || '/', SERVICE_HOST_URL + '/');
    const headers = { ...req.headers, host: target.host };
    delete headers['accept-encoding'];
    const isIndex = (req.method === 'GET' || req.method === 'HEAD') && (target.pathname === '/' || target.pathname === '/index.html');
    const up = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search,
      method: req.method,
      headers
    }, (upRes) => {
      const respHeaders = { ...upRes.headers };
      if (isIndex && upRes.statusCode === 200 && String(respHeaders['content-type'] || '').includes('text/html')) {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8');
          if (html.includes('<head>')) html = html.replace('<head>', '<head>' + SUBPATH_BOOT_SCRIPT);
          else html = SUBPATH_BOOT_SCRIPT + html;
          const buf = Buffer.from(html, 'utf8');
          delete respHeaders['content-length'];
          respHeaders['content-length'] = String(buf.length);
          respHeaders['cache-control'] = 'no-store';
          res.writeHead(200, respHeaders);
          res.end(req.method === 'HEAD' ? undefined : buf);
          resolve();
        });
        return;
      }
      res.writeHead(upRes.statusCode || 502, respHeaders);
      upRes.pipe(res);
      upRes.on('end', resolve);
      upRes.on('error', resolve);
    });
    up.on('error', (err) => {
      if (!res.headersSent) send(res, 502, { ok: false, code: 'AITOOL_SERVICE_UNREACHABLE', error: err.message });
      else res.end();
      resolve();
    });
    req.pipe(up);
  });
}

function createServer() {
  const routes = buildRoutes();
  const resolve = (method, urlPath) => resolveDynamicRoute(method, urlPath);
  const rawServer = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const handler = routes[`${req.method} ${urlPath}`] || resolve(req.method || 'GET', urlPath);
    if (urlPath === '/health' && handler) {
      try { return await handler(req, res); } catch (err) { return send(res, 500, { ok: false, error: err.message }); }
    }
    const user = await verifyHostSession(req);
    if (!user) return send(res, 401, { ok: false, code: 'UNAUTHORIZED', error: '需要有效的平台管理员会话' });
    try {
      if (handler) await handler(req, res, user);
      else await proxyToServiceHost(req, res);
    } catch (err) {
      if (!res.headersSent) send(res, 502, { ok: false, code: err.code || 'HUB_UNAVAILABLE', error: err.message || '内部错误' });
      else res.end();
    }
  });
  rawServer.on('upgrade', async (req, socket, head) => {
    try {
      const user = await verifyHostSession(req);
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const target = new URL(req.url || '/', SERVICE_HOST_URL + '/');
      const upstream = net.connect(Number(target.port || 80), target.hostname, () => {
        const lines = [`${req.method || 'GET'} ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i];
          if (k.toLowerCase() === 'host') continue;
          lines.push(`${k}: ${req.rawHeaders[i + 1]}`);
        }
        upstream.write(lines.join('\r\n') + '\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    } catch {
      socket.destroy();
    }
  });
  return { server: rawServer, host: HOST, port: PORT };
}

module.exports = { createServer, validateRunBody, verifyHostSession };

if (require.main === module) {
  const { server } = createServer();
  server.listen(PORT, HOST, () => console.log(`[aitoolcli-web] listening on http://${HOST}:${PORT}`));
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { console.log(`[aitoolcli-web] ${sig}`); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
  }
}
