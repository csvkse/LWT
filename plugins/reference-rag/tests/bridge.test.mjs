import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmpVol = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-rag-bridge-'));
process.env.REFERENCERAG_VOLUME_DIR = tmpVol;

const require = createRequire(import.meta.url);
const { createBridgeServer } = require('../lib/bridge');

function requestJson(baseUrl, method, reqPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${baseUrl}${reqPath}`, {
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Bridge control plane health, config/set, start (external-endpoint), and rag/search invoke', async () => {
  // 1. Start mock upstream ReferenceRAG server
  let receivedApiKey = '';
  const mockUpstream = http.createServer((req, res) => {
    if (req.url === '/api/system/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok' }));
    }
    if (req.url === '/api/search') {
      receivedApiKey = req.headers['x-api-key'] || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, hits: [{ title: 'Docker Guide', score: 0.92 }] }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

  // 2. Start bridge server
  const bridge = createBridgeServer();
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;

  try {
    const health = await requestJson(bridgeUrl, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    // Stopped state returns 503 for rag/search
    const stoppedSearch = await requestJson(bridgeUrl, 'POST', '/rag/search', { query: 'docker' });
    assert.equal(stoppedSearch.status, 503);

    // Save config + secret
    const saved = await requestJson(bridgeUrl, 'POST', '/config/set', {
      config: { mode: 'external-endpoint', externalUrl: upstreamUrl },
      secrets: { upstreamApiKey: 'sk-proj-test-secret-key-1234567890' }
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.secrets.upstreamApiKey, 'sk-***7890');

    // Start runtime
    const started = await requestJson(bridgeUrl, 'POST', '/start');
    assert.equal(started.status, 200);
    assert.equal(started.body.fsm.state, 'HEALTHY');

    // Invoke rag/search and verify X-API-Key injection
    const search = await requestJson(bridgeUrl, 'POST', '/rag/search', { query: 'docker' });
    assert.equal(search.status, 200);
    assert.equal(search.body.hits[0].title, 'Docker Guide');
    assert.equal(receivedApiKey, 'sk-proj-test-secret-key-1234567890');

    // Stop runtime
    const stopped = await requestJson(bridgeUrl, 'POST', '/stop');
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.fsm.state, 'STOPPED');
  } finally {
    await new Promise((r) => bridge.close(r));
    await new Promise((r) => mockUpstream.close(r));
    fs.rmSync(tmpVol, { recursive: true, force: true });
  }
});
