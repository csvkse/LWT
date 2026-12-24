'use strict';

/**
 * Minimal client for the sibling agents-hub control API.
 *
 * The bridge never installs the AITool runtime itself and never talks to the
 * AITool ServiceHost directly: everything goes through agents-hub, which owns
 * the versioned runtime tree, the shared ServiceHost lock and the sealed
 * managed-run arguments. Auth uses either the platform-injected internal
 * secret (via the host gateway) or the hub's persisted control token.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const DEFAULT_HUB_PORT = 18084;

function detectHubPort() {
  for (const key of ['AGENTS_HUB_PORT', 'LWT_PORT_AGENTS_HUB', 'LWT_PLUGIN_PORT_AGENTS_HUB']) {
    const raw = process.env[key];
    const parsed = Number.parseInt(raw || '', 10);
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
  }
  return DEFAULT_HUB_PORT;
}

function detectHubBaseUrl() {
  const explicit = (process.env.AGENTS_HUB_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  return `http://127.0.0.1:${detectHubPort()}`;
}

/** Locate the hub's persisted control token inside its sibling data volume. */
function resolveHubToken() {
  const envTok = (process.env.AGENTS_HUB_TOKEN || '').trim();
  if (envTok) return envTok;
  const volumeDir = (process.env.AITOOLCLI_WEB_VOLUME_DIR || '').trim();
  const candidates = [];
  if (process.env.LWT_VOLUME_AGENTS_HUB) candidates.push(process.env.LWT_VOLUME_AGENTS_HUB);
  if (process.env.LWT_VOLUMES_ROOT) candidates.push(path.join(process.env.LWT_VOLUMES_ROOT, 'agents-hub'));
  if (volumeDir) {
    candidates.push(path.join(path.dirname(volumeDir), 'agents-hub'));
    candidates.push(path.join(path.dirname(path.dirname(volumeDir)), 'agents-hub'));
  }
  for (const dir of candidates) {
    for (const rel of ['state/control.token', 'control.token']) {
      const file = path.join(dir, rel);
      try {
        const value = fs.readFileSync(file, 'utf8').trim();
        if (value) return value;
      } catch { /* try next */ }
    }
  }
  return '';
}

function hubHeaders() {
  const headers = { Accept: 'application/json' };
  const internal = (process.env.LWT_INTERNAL_SECRET || '').trim();
  if (internal) headers['X-LWT-Internal-Secret'] = internal;
  const token = resolveHubToken();
  if (token) headers['X-Agents-Hub-Token'] = token;
  return headers;
}

/**
 * Issue one JSON request against agents-hub. Returns { status, body } or throws
 * an Error with `.code` when hub is unreachable/unauthorized.
 */
function hubRequest(method, urlPath, body, timeoutMs = 15000) {
  const base = detectHubBaseUrl();
  let target;
  try {
    target = new URL(urlPath, base + '/');
  } catch (err) {
    return Promise.reject(Object.assign(new Error('agents-hub 地址无效'), { code: 'HUB_CONFIG_INVALID' }));
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return Promise.reject(Object.assign(new Error('agents-hub 仅支持 http/https'), { code: 'HUB_CONFIG_INVALID' }));
  }
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method,
        timeout: timeoutMs,
        headers: {
          ...hubHeaders(),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {})
        }
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) { req.destroy(new Error('agents-hub 响应过大')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = { error: raw }; }
          resolve({ status: res.statusCode || 0, body: parsed });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('agents-hub 请求超时'), { code: 'HUB_TIMEOUT' }));
    });
    req.on('error', (err) => {
      reject(Object.assign(err, { code: err.code || 'HUB_UNAVAILABLE' }));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

module.exports = { detectHubBaseUrl, resolveHubToken, hubRequest, hubHeaders };
