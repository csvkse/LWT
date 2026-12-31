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
  let failPrimarySearch = false;
  const mockUpstream = http.createServer((req, res) => {
    if (req.url === '/api/system/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok' }));
    }
    if (req.url === '/api/knowledge-bases') {
      receivedApiKey = req.headers['x-api-key'] || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([
        { Id: 'kb_hist', Name: '历史考据笔记', Description: '唐代考据', Enabled: true, IsBookshelf: false, Mode: 'Hybrid' },
        { Id: 'kb_off', Name: '已禁用库', Enabled: false, IsBookshelf: false, Mode: 'Hybrid' }
      ]));
    }
    if (req.url === '/api/knowledge-base-search') {
      receivedApiKey = req.headers['x-api-key'] || '';
      if (failPrimarySearch) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'embedding unavailable' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        outcome: 'matched',
        completeness: 'complete',
        requestedMode: 'hybrid',
        hits: [
          {
            citationRef: { knowledgeBaseId: 'kb_hist', documentId: 'doc_1', chunkId: 'c1' },
            title: 'Docker Guide',
            sourceKey: 'docs/docker.md',
            startLine: 10,
            endLine: 25,
            excerpt: 'A'.repeat(120),
            score: 0.92
          },
          {
            citationRef: { knowledgeBaseId: 'kb_hist', documentId: 'doc_2', chunkId: 'c2' },
            title: 'Excluded Chapter',
            sourceKey: 'chapters/ch1.md',
            excerpt: 'should be excluded',
            score: 0.95
          }
        ]
      }));
    }
    if (req.url.startsWith('/api/BM25Index/search')) {
      receivedApiKey = req.headers['x-api-key'] || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        Query: 'docker',
        TotalResults: 1,
        Results: [{ Title: 'BM25 Fallback Doc', SourceKey: 'bm25/doc.md', Content: 'fallback snippet', Score: 0.77 }]
      }));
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

    // Invoke rag/sources
    const sources = await requestJson(bridgeUrl, 'GET', '/rag/sources');
    assert.equal(sources.status, 200);
    assert.equal(sources.body.ok, true);
    assert.equal(sources.body.sources.length, 1);
    assert.equal(sources.body.sources[0].id, 'kb_hist');

    // Invoke rag/search and verify X-API-Key injection, truncation & excludeSourceKeys
    const search = await requestJson(bridgeUrl, 'POST', '/rag/search', {
      query: 'docker',
      kbIds: ['kb_hist'],
      maxChunkChars: 40,
      excludeSourceKeys: ['chapters/ch1.md']
    });
    assert.equal(search.status, 200);
    assert.equal(search.body.ok, true);
    assert.equal(search.body.engine, 'hybrid');
    assert.equal(search.body.degraded, false);
    assert.equal(search.body.hits.length, 1);
    assert.equal(search.body.hits[0].title, 'Docker Guide');
    assert.equal(search.body.hits[0].content.length, 41); // 40 + '…'
    assert.equal(receivedApiKey, 'sk-proj-test-secret-key-1234567890');

    // Verify automatic BM25 fallback when primary search fails
    failPrimarySearch = true;
    const scoped = await requestJson(bridgeUrl, 'POST', '/rag/search', { query: 'docker', kbIds: ['kb_hist'] });
    assert.equal(scoped.status, 502);
    const fallback = await requestJson(bridgeUrl, 'POST', '/rag/search', { query: 'docker' });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.engine, 'bm25');
    assert.equal(fallback.body.degraded, true);
    assert.equal(fallback.body.hits[0].title, 'BM25 Fallback Doc');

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
