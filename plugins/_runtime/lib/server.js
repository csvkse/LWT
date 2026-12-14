'use strict';

/**
 * Shared HTTP scaffolding for LWT plugin bridges.
 *
 * A bridge is a loopback HTTP server with four recurring concerns:
 *   - JSON responses with no-store caching
 *   - a bounded request body reader
 *   - two accepted credentials (platform session JWT, bridge token)
 *   - a tiny route table with `METHOD /path` keys
 *
 * This module owns those four. Everything else — which routes exist, what they
 * do, what the upstream is — belongs to the plugin.
 *
 * @module lwt-plugin-runtime/server
 */

const http = require('node:http');
const crypto = require('node:crypto');

const API_VERSION = 1;

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<object>} Parsed JSON body, `{}` when empty.
 */
function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error(`invalid JSON body: ${err.message}`), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** Extract a bearer value from the Authorization header. */
function bearer(req) {
  return (req.headers.authorization || '').toString().replace(/^Bearer\s+/i, '').trim();
}

/** Read one platform session cookie. */
function sessionCookie(req) {
  const match = /(?:^|;\s*)lwt_token=([^;]+)/.exec((req.headers.cookie || '').toString());
  return match ? decodeURIComponent(match[1]) : '';
}

/**
 * A JWT is three dot-separated segments above a minimum length.
 *
 * Kept for backwards compatibility with existing callers, but it proves nothing:
 * a forged `aaa.bbb.ccc` passes. Never use it as a credential check.
 */
function looksLikeJwt(value) {
  return typeof value === 'string' && value.split('.').length === 3 && value.length > 40;
}

/**
 * Constant-time string comparison. Both sides are SHA-256 hashed first so the
 * compared buffers always share a length (timingSafeEqual throws otherwise) and
 * the comparison time does not leak the secret length. Empty values never match,
 * so a missing header cannot become a credential.
 */
function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || b.length === 0) return false;
  const left = crypto.createHash('sha256').update(a, 'utf8').digest();
  const right = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

/**
 * Build the default authorizer: a matching bridge token or the platform-injected
 * internal secret.
 *
 * The internal secret is the platform's own per-plugin value (injected as
 * `LWT_INTERNAL_SECRET` at spawn and as `X-LWT-Internal-Secret` on proxied
 * requests). Accepting it lets the platform call control-plane endpoints that
 * must not be reachable by a browser, without the platform ever reading the
 * bridge token persisted in the plugin volume.
 *
 * `allowLegacyJwtFallback` restores the old, unsafe behaviour of trusting any
 * three-segment string in Authorization / token header / session cookie. It is
 * off by default; enable it only for a caller that cannot yet route through the
 * platform proxy (which injects the internal secret).
 *
 * @param {object} opts
 * @param {() => string} [opts.getBridgeToken]
 * @param {() => string} [opts.getInternalSecret]
 * @param {string} [opts.bridgeTokenHeader]
 * @param {string} [opts.internalSecretHeader]
 * @param {string} [opts.tokenHeader]
 * @param {boolean} [opts.allowLegacyJwtFallback=false]
 */
function createAuthorizer(opts) {
  const bridgeTokenHeader = (opts.bridgeTokenHeader || 'x-lwt-bridge-token').toLowerCase();
  const internalSecretHeader = (opts.internalSecretHeader || 'x-lwt-internal-secret').toLowerCase();
  const tokenHeader = (opts.tokenHeader || 'x-lwt-token').toLowerCase();
  const allowLegacyJwtFallback = opts.allowLegacyJwtFallback === true;

  return function authorized(req) {
    const header = (name) => (req.headers[name] || '').toString().trim();

    const bridge = header(bridgeTokenHeader);
    const expected = typeof opts.getBridgeToken === 'function' ? opts.getBridgeToken() : opts.getBridgeToken;
    if (constantTimeEqual(bridge, expected)) return true;

    const internal = header(internalSecretHeader);
    const expectedInternal = typeof opts.getInternalSecret === 'function'
      ? opts.getInternalSecret()
      : opts.getInternalSecret;
    if (constantTimeEqual(internal, expectedInternal)) return true;

    if (!allowLegacyJwtFallback) return false;

    const candidates = [bearer(req), header(tokenHeader), sessionCookie(req)];
    return candidates.some(looksLikeJwt);
  };
}

/**
 * Create the bridge server. The caller owns `listen` and shutdown.
 *
 * @param {object} opts
 * @param {Record<string, (req, res) => any>} opts.routes  Keys are `"GET /path"`.
 * @param {(method: string, urlPath: string) => any} [opts.resolve]  Optional dynamic resolver.
 * @param {(req) => boolean} opts.authorized
 * @param {string[]} [opts.publicPaths]  Paths reachable without credentials.
 * @param {number} [opts.maxBodyBytes]
 * @param {(err: any, req: any, res: any) => void} [opts.onError]
 */
function createBridgeServer(opts) {
  const routes = opts.routes || {};
  const resolve = typeof opts.resolve === 'function' ? opts.resolve : null;
  const publicPaths = new Set(opts.publicPaths || ['/health']);
  const maxBodyBytes = Number.isInteger(opts.maxBodyBytes) ? opts.maxBodyBytes : 256 * 1024;

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const handler = routes[`${req.method} ${urlPath}`] || (resolve ? resolve(req.method || 'GET', urlPath) : null);

    if (!handler) {
      json(res, 404, { ok: false, error: `no route for ${req.method} ${urlPath}` });
      return;
    }

    if (!publicPaths.has(urlPath) && !opts.authorized(req)) {
      json(res, 401, { ok: false, error: 'unauthorized: platform session or bridge token required' });
      return;
    }

    try {
      await handler(req, res);
    } catch (err) {
      const status = err && err.status ? err.status : 500;
      if (!res.headersSent) {
        json(res, status, { ok: false, error: err && err.message ? err.message : 'internal error' });
      } else if (typeof opts.onError === 'function') {
        opts.onError(err, req, res);
      }
    }
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return { server, json, readBody };
}

module.exports = {
  API_VERSION,
  json,
  readBody,
  bearer,
  sessionCookie,
  looksLikeJwt,
  constantTimeEqual,
  createAuthorizer,
  createBridgeServer
};
