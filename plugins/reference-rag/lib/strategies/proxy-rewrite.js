'use strict';

/**
 * Subpath & SignalR Reverse Proxy Strategy.
 * - Injects <base href="/plugins/reference-rag/"> into root HTML responses
 * - Forwards HTTP & WebSocket/SignalR upgrades seamlessly
 * - Rewrites Location headers so redirects stay within the plugin subpath
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const SUBPATH_PREFIX = '/plugins/reference-rag/';

function injectBaseHref(html, baseHref = SUBPATH_PREFIX) {
  if (typeof html !== 'string' || /<base\s/i.test(html)) return html;
  return html.replace(/<head(\s[^>]*)?>/i, (m) => `${m}\n  <base href="${baseHref}">`);
}

function rewriteLocationHeader(location, baseHref = SUBPATH_PREFIX) {
  if (typeof location !== 'string' || !location) return location;
  if (location.startsWith('/') && !location.startsWith('//') && !location.startsWith(baseHref)) {
    return `${baseHref.replace(/\/+$/, '')}${location}`;
  }
  return location;
}

function proxyHttpRequest(req, res, targetBaseUrl, authStrategy, secrets, options = {}) {
  const baseHref = options.baseHref || SUBPATH_PREFIX;
  let targetUrl;
  try {
    targetUrl = new URL(req.url || '/', targetBaseUrl);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: `Invalid upstream URL: ${err.message}` }));
    return;
  }

  const client = targetUrl.protocol === 'https:' ? https : http;
  const headers = authStrategy.applyUpstreamHeaders(req.headers, secrets);
  headers.host = targetUrl.host;
  // HTML must remain editable for the mount base, including nested deep links.
  if (headers.accept?.includes('text/html')) headers['accept-encoding'] = 'identity';
  headers['x-forwarded-prefix'] = baseHref.replace(/\/+$/, '');

  const upstreamReq = client.request({
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
    path: `${targetUrl.pathname}${targetUrl.search}`,
    method: req.method,
    headers,
    timeout: options.timeoutMs || 30000
  }, (upstreamRes) => {
    const outHeaders = { ...upstreamRes.headers };
    if (outHeaders.location) {
      outHeaders.location = rewriteLocationHeader(outHeaders.location, baseHref);
    }
    const contentType = String(outHeaders['content-type'] || '');
    const isHtml = contentType.includes('text/html') && !outHeaders['content-encoding'];

    if (isHtml) {
      const chunks = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        const rewritten = injectBaseHref(Buffer.concat(chunks).toString('utf8'), baseHref);
        // The buffered representation is no longer chunked and has a different validator.
        delete outHeaders['transfer-encoding'];
        delete outHeaders.etag;
        outHeaders['content-length'] = Buffer.byteLength(rewritten, 'utf8');
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        res.end(rewritten);
      });
      return;
    }

    res.writeHead(upstreamRes.statusCode || 200, outHeaders);
    upstreamRes.pipe(res);
  });

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('Upstream request timeout'));
  });

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: `Upstream unreachable: ${err.message}` }));
    } else {
      res.end();
    }
  });

  req.pipe(upstreamReq);
}

function proxyWebSocketUpgrade(req, socket, head, targetBaseUrl, authStrategy, secrets) {
  let targetUrl;
  try {
    targetUrl = new URL(req.url || '/', targetBaseUrl);
  } catch {
    socket.destroy();
    return;
  }
  const port = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
  const upstreamSocket = net.connect(port, targetUrl.hostname, () => {
    const headers = authStrategy.applyUpstreamHeaders(req.headers, secrets);
    headers.host = targetUrl.host;
    const headerLines = [`${req.method || 'GET'} ${targetUrl.pathname}${targetUrl.search} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) headerLines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    }
    upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) upstreamSocket.write(head);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });
  upstreamSocket.on('error', () => socket.destroy());
  socket.on('error', () => upstreamSocket.destroy());
}

module.exports = {
  SUBPATH_PREFIX,
  injectBaseHref,
  rewriteLocationHeader,
  proxyHttpRequest,
  proxyWebSocketUpgrade
};
