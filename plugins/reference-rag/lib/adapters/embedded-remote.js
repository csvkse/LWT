'use strict';

/**
 * Scheme A Default Adapter: EmbeddedRemoteProcessAdapter.
 * Runs ReferenceRAG.WebHost (GpuBackend=remote, linux-musl-x64) as an isolated
 * resident child process inside the LWT container with strict memory & rate-limit
 * guardrails so it never destabilizes LWT WebHost or starves ai-gateway.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

function httpProbe(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, statusCode: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
  });
}

class EmbeddedRemoteProcessAdapter {
  constructor(options = {}) {
    this.name = 'embedded-remote';
    this.volumeDir = options.volumeDir;
    this.webPort = Number.parseInt(options.webPort || process.env.REFERENCERAG_WEB_PORT || '18127', 10);
    this.child = null;
    this.logs = [];
  }

  resolveBinaryPath(config = {}) {
    if (config.embeddedBinaryPath && fs.existsSync(config.embeddedBinaryPath)) {
      return config.embeddedBinaryPath;
    }
    const candidates = [
      path.join(this.volumeDir, 'versions', 'current', 'ReferenceRAG.WebHost'),
      path.join(this.volumeDir, 'bin', 'ReferenceRAG.WebHost')
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return '';
  }

  async probe(config = {}) {
    const bin = this.resolveBinaryPath(config);
    if (!bin) {
      return {
        ok: false,
        missingArtifact: true,
        error: '未找到 ReferenceRAG Remote/Slim 可执行文件，请在控制台配置二进制路径或切换外部端点模式'
      };
    }
    return { ok: true, binaryPath: bin, endpoint: `http://127.0.0.1:${this.webPort}` };
  }

  buildChildEnv(config = {}, secrets = {}) {
    const heapBytes = Math.round((config.gcHeapHardLimitMb || 384) * 1024 * 1024);
    return {
      ...process.env,
      ASPNETCORE_URLS: `http://127.0.0.1:${this.webPort}`,
      REFERENCERAG_PROFILE: 'remote',
      REFERENCERAG_CONTENT_ROOT: path.join(this.volumeDir, 'data'),
      // Memory & GC isolation to protect LWT host container
      DOTNET_GCHeapHardLimit: `0x${heapBytes.toString(16)}`,
      DOTNET_GCServer: '0',
      // Anti-flapping & rate-limit guardrails
      REFERENCERAG_INDEXER_CONCURRENCY: String(config.indexerConcurrency || 2),
      REFERENCERAG_INDEXER_DEBOUNCE_MS: String(config.indexerDebounceMs || 1500),
      REFERENCERAG_INDEXER_MAX_WAIT_MS: String(config.indexerMaxWaitMs || 10000),
      REFERENCERAG_INDEXER_RPM_LIMIT: String(config.indexerRpmLimit || 60),
      REFERENCERAG_ENABLE_BM25_FALLBACK: String(config.enableBm25Fallback !== false),
      ...(config.remoteEmbeddingBaseUrl ? { REFERENCERAG_REMOTE_EMBEDDING_URL: config.remoteEmbeddingBaseUrl } : {}),
      ...(config.remoteEmbeddingModel ? { REFERENCERAG_REMOTE_EMBEDDING_MODEL: config.remoteEmbeddingModel } : {}),
      ...(secrets.remoteEmbeddingApiKey ? { REFERENCERAG_REMOTE_EMBEDDING_KEY: secrets.remoteEmbeddingApiKey } : {}),
      ...(secrets.upstreamApiKey ? { REFERENCERAG_API_KEY: secrets.upstreamApiKey } : {})
    };
  }

  async start(config = {}, secrets = {}) {
    const probed = await this.probe(config);
    if (!probed.ok) throw new Error(probed.error);

    if (this.child?.killed) throw new Error('ReferenceRAG is still stopping');
    if (this.child) {
      return { endpoint: `http://127.0.0.1:${this.webPort}`, pid: this.child.pid };
    }

    const env = this.buildChildEnv(config, secrets);
    this.child = spawn(probed.binaryPath, [], {
      cwd: path.dirname(probed.binaryPath),
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const pushLog = (stream, chunk) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        this.logs.push(`[${stream}] ${line}`);
        if (this.logs.length > 200) this.logs.shift();
      }
    };
    this.child.stdout.on('data', (c) => pushLog('out', c));
    this.child.stderr.on('data', (c) => pushLog('err', c));
    const child = this.child;
    const release = () => { if (this.child === child) this.child = null; };
    child.once('exit', release);
    child.on('error', err => pushLog('err', err.message));
    child.once('close', release);
    await once(child, 'spawn');

    return { endpoint: `http://127.0.0.1:${this.webPort}`, pid: this.child.pid };
  }

  async stop() {
    if (!this.child) return;
    const proc = this.child;
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = once(proc, 'exit', { signal: AbortSignal.timeout(15000) });
    proc.kill('SIGTERM');
    await exited;
  }

  async healthCheck() {
    if (!this.child || this.child.killed) {
      return { ok: false, error: 'embedded process not running' };
    }
    return httpProbe(`http://127.0.0.1:${this.webPort}/api/system/health`);
  }

  getEndpoint() {
    return `http://127.0.0.1:${this.webPort}`;
  }

  getLogs(tail = 50) {
    return this.logs.slice(-tail);
  }
}

module.exports = { EmbeddedRemoteProcessAdapter };
