import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAuthStrategy, maskSecret } = require('../lib/strategies/auth');
const { injectBaseHref, rewriteLocationHeader } = require('../lib/strategies/proxy-rewrite');

test('PlatformSessionToApiKeyStrategy strips cookies/internal secret and injects X-API-Key', () => {
  const strategy = createAuthStrategy('platform-to-apikey');
  const headers = strategy.applyUpstreamHeaders({
    host: 'example.com',
    cookie: 'lwt_session=abc',
    'x-lwt-internal-secret': 'internal',
    accept: 'application/json'
  }, { upstreamApiKey: 'sk-proj-test-secret-key-1234567890' });

  assert.equal(headers.cookie, undefined);
  assert.equal(headers['x-lwt-internal-secret'], undefined);
  assert.equal(headers['x-api-key'], 'sk-proj-test-secret-key-1234567890');
  assert.equal(headers.accept, 'application/json');
});

test('Secret masking never exposes full key', () => {
  assert.equal(maskSecret('sk-proj-test-secret-key-1234567890'), 'sk-***7890');
  assert.equal(maskSecret('short'), '***');
  assert.equal(maskSecret(''), '');
});

test('Subpath HTML <base> injection and Location header rewrite', () => {
  const html = '<html><head><title>RAG</title></head><body></body></html>';
  const rewritten = injectBaseHref(html);
  assert.match(rewritten, /<base href="\/plugins\/reference-rag\/">/);
  // Idempotent if already present
  assert.equal(injectBaseHref(rewritten), rewritten);

  assert.equal(rewriteLocationHeader('/chat'), '/plugins/reference-rag/chat');
  assert.equal(rewriteLocationHeader('/plugins/reference-rag/chat'), '/plugins/reference-rag/chat');
});
