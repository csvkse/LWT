'use strict';

/**
 * Thin HTTP client for CloudCLI's own REST API.
 *
 * The bridge does not reimplement CloudCLI's session model; it forwards to the
 * endpoints CloudCLI already exposes and keeps the API key server-side.
 *
 * Authentication: `x-api-key`, a per-user key created through
 * `POST /api/settings/api-keys`. A global `API_KEY` env var would also gate
 * every browser `/api` call, so the bridge never configures one.
 */

const http = require('node:http');

const DEFAULT_TIMEOUT_MS = 30 * 1000;

function request(baseUrl, apiKey, method, routePath, body, timeoutMs) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(routePath, baseUrl);
    } catch (err) {
      resolve({ ok: false, status: 0, error: `invalid CloudCLI URL: ${err.message}` });
      return;
    }

    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const headers = { Accept: 'application/json' };
    if (apiKey) headers['x-api-key'] = apiKey;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: timeoutMs || DEFAULT_TIMEOUT_MS
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { /* non-JSON upstream */ }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: parsed, raw });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, error: `CloudCLI request timed out after ${timeoutMs || DEFAULT_TIMEOUT_MS}ms` });
    });
    req.on('error', (err) => resolve({ ok: false, status: 0, error: err.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

class CloudcliApi {
  constructor(getBaseUrl, getApiKey) {
    this.getBaseUrl = getBaseUrl;
    this.getApiKey = getApiKey;
  }

  call(method, routePath, body, timeoutMs) {
    const base = this.getBaseUrl();
    if (!base) return Promise.resolve({ ok: false, status: 0, error: 'CloudCLI is not running' });
    return request(base, this.getApiKey(), method, routePath, body, timeoutMs);
  }

  capabilities() { return this.call('GET', '/api/agent/capabilities'); }

  session(sessionId) {
    return this.call('GET', `/api/agent/sessions/${encodeURIComponent(sessionId)}`);
  }

  /**
   * Start (or continue) an agent run. CloudCLI's POST /api/agent already
   * normalises providers, permission modes and session continuation, so the
   * bridge validates shapes only and forwards the rest untouched.
   */
  runAgent(payload, timeoutMs) {
    return this.call('POST', '/api/agent', payload, timeoutMs);
  }

  /** CloudCLI health, used when the supervisor needs a second opinion. */
  health() { return this.call('GET', '/health', undefined, 3000); }
}

module.exports = { CloudcliApi };
