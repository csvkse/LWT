'use strict';

/**
 * ExternalEndpointAdapter: zero-overhead attach to an existing ReferenceRAG
 * instance (e.g., Windows DesktopHost with HTTP enabled or LAN GPU server).
 */

const { probeUrl } = require('./readiness');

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
