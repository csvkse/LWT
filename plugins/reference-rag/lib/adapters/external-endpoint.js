'use strict';

/**
 * ExternalEndpointAdapter: zero-overhead attach to an existing ReferenceRAG
 * instance (e.g., Windows DesktopHost with HTTP enabled or LAN GPU server).
 */

const http = require('node:http');
const https = require('node:https');

function probeUrl(urlStr, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return resolve({ ok: false, error: err.message });
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(parsed, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, statusCode: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
  });
}

class ExternalEndpointAdapter {
  constructor() {
    this.name = 'external-endpoint';
    this.endpoint = '';
  }

  async probe(config = {}) {
    const base = (config.externalUrl || '').trim().replace(/\/+$/, '');
    if (!base) {
      return { ok: false, error: '外部端点地址 (externalUrl) 未配置' };
    }
    this.endpoint = base;
    const res = await probeUrl(`${base}/api/system/health`);
    return res.ok
      ? { ok: true, endpoint: base }
      : { ok: false, error: `外部实例探活失败 (${base}): ${res.error || res.statusCode}` };
  }

  async start(config = {}) {
    const probed = await this.probe(config);
    if (!probed.ok) throw new Error(probed.error);
    return { endpoint: this.endpoint };
  }

  async stop() {
    // External instance lifecycle is owned outside LWT; detach only.
  }

  async healthCheck(config = {}) {
    const base = this.endpoint || (config.externalUrl || '').trim().replace(/\/+$/, '');
    if (!base) return { ok: false, error: 'externalUrl not configured' };
    return probeUrl(`${base}/api/system/health`);
  }

  getEndpoint() {
    return this.endpoint;
  }

  getLogs() {
    return ['[info] ExternalEndpointAdapter: logs are managed by the remote ReferenceRAG host.'];
  }
}

module.exports = { ExternalEndpointAdapter };
