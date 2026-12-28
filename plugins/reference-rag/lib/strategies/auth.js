'use strict';

/**
 * Auth Bridge Strategies (Strategy Pattern).
 * Browser users authenticate once via LWT platform_session; the bridge injects
 * upstream X-API-Key server-side so secrets never reach the browser.
 */

function maskSecret(val) {
  if (typeof val !== 'string' || !val) return '';
  if (val.length <= 8) return '***';
  return `${val.slice(0, 3)}***${val.slice(-4)}`;
}

class PlatformSessionToApiKeyStrategy {
  constructor() {
    this.name = 'platform-to-apikey';
  }

  applyUpstreamHeaders(reqHeaders, secrets = {}) {
    const headers = { ...reqHeaders };
    delete headers.host;
    delete headers.cookie;
    delete headers['x-lwt-internal-secret'];
    if (secrets.upstreamApiKey) {
      headers['x-api-key'] = secrets.upstreamApiKey;
    }
    return headers;
  }
}

class PassthroughTokenStrategy {
  constructor() {
    this.name = 'passthrough';
  }

  applyUpstreamHeaders(reqHeaders) {
    const headers = { ...reqHeaders };
    delete headers.host;
    delete headers['x-lwt-internal-secret'];
    return headers;
  }
}

class AnonymousStrategy {
  constructor() {
    this.name = 'anonymous';
  }

  applyUpstreamHeaders(reqHeaders) {
    const headers = { ...reqHeaders };
    delete headers.host;
    delete headers.cookie;
    delete headers.authorization;
    delete headers['x-api-key'];
    delete headers['x-lwt-internal-secret'];
    return headers;
  }
}

function createAuthStrategy(name = 'platform-to-apikey') {
  switch (name) {
    case 'passthrough':
      return new PassthroughTokenStrategy();
    case 'anonymous':
      return new AnonymousStrategy();
    case 'platform-to-apikey':
    default:
      return new PlatformSessionToApiKeyStrategy();
  }
}

function maskSecretsObject(secrets = {}) {
  return {
    upstreamApiKey: maskSecret(secrets.upstreamApiKey),
    remoteEmbeddingApiKey: maskSecret(secrets.remoteEmbeddingApiKey),
    remoteRerankApiKey: maskSecret(secrets.remoteRerankApiKey)
  };
}

module.exports = {
  maskSecret,
  maskSecretsObject,
  createAuthStrategy,
  PlatformSessionToApiKeyStrategy,
  PassthroughTokenStrategy,
  AnonymousStrategy
};
