'use strict';

/**
 * Async background installer for Orca server (`orca-server-linux-*.tar.gz`)
 * and optional browser web client (`web-index.html` extracted from `.deb`).
 *
 * @module orca/installer
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const runtime = require('./runtime');
const configStore = require('./config');
const { resolveLib } = require('./runtime-lib');
const { createJobRegistry, runCommand } = resolveLib('jobs');

class JobRegistry {
  constructor() {
    this.inner = createJobRegistry({
      jobsPath: path.join(configStore.VOLUME_DIR, 'run', 'jobs.json'),
      successState: 'succeeded',
      maxLogLines: 250
    });
  }
  create(kind) { return this.inner.create(kind); }
  update(id, patch) { return this.inner.update(id, patch); }
  log(id, text) { return this.inner.log(id, text); }
  get(id) { return this.inner.get(id); }
  latest(kind) { return this.inner.latest(kind); }
  active() { return this.inner.active(); }
}

function findFileRecursive(root, filename, maxDepth = 6, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(root)) return '';
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name === filename) return full;
    if (entry.isDirectory()) {
      const hit = findFileRecursive(full, filename, maxDepth, depth + 1);
      if (hit) return hit;
    }
  }
  return '';
}

function installCliShim(config) {
  if (!config || config.exposeCliOnPath === false) return;
  const dir = config.cliShimDir || '/usr/local/sbin';
  const target = path.join(dir, 'orca-ide');
  const cli = runtime.orcaCliPath();
  if (!fs.existsSync(cli)) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const content = `#!/bin/sh\nORCA_USER_DATA="${runtime.orcaDataDir()}" ORCA_USER_DATA_PATH="${runtime.orcaDataDir()}" HOME="${runtime.orcaHome()}" exec "${cli}" "$@"\n`;
    const tmp = `${target}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, content, { mode: 0o755 });
    fs.renameSync(tmp, target);
  } catch { /* non-fatal when shim dir is read-only */ }
}

async function installOrca({ jobs, jobId, version, includeWebClient, downloadBaseUrl, onComplete }) {
  const cleanVer = String(version || '1.4.315').trim().replace(/^v/, '');
  const baseUrl = String(downloadBaseUrl || 'https://github.com/stablyai/orca/releases/download').replace(/\/+$/, '');
  const { arch, debArch } = runtime.archTuple();
  const targetDir = runtime.versionDir(cleanVer);
  const tmpDir = path.join(runtime.RUNTIME_DIR, `tmp-${cleanVer}-${process.pid}-${Date.now().toString(36)}`);
  const serverUrl = `${baseUrl}/v${cleanVer}/orca-server-linux-${arch}.tar.gz`;
  const debUrl = `${baseUrl}/v${cleanVer}/orca-ide_${cleanVer}_${debArch}.deb`;

  const emit = (line) => jobs.log(jobId, line);

  try {
    if (runtime.detectLibc() === 'musl') {
      throw new Error('Orca orcad requires glibc (Ubuntu/Debian). Current container uses musl (Alpine).');
    }
    fs.mkdirSync(runtime.VERSIONS_DIR, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    jobs.update(jobId, { state: 'running', step: 'download-server', percent: 10, message: `下载 orca-server v${cleanVer}` });
    emit(`Downloading ${serverUrl}`);
    const serverTar = path.join(tmpDir, 'orca-server.tar.gz');
    let res = await runCommand('curl', ['-fSL', '--connect-timeout', '15', '--max-time', '300', '-o', serverTar, serverUrl], { onOutput: emit });
    if (res.code !== 0) throw new Error(`Failed to download orca-server (exit ${res.code})`);

    jobs.update(jobId, { step: 'extract-server', percent: 45, message: '解压 orca-server 运行时' });
    const stageDir = path.join(tmpDir, 'stage');
    fs.mkdirSync(stageDir, { recursive: true });
    res = await runCommand('tar', ['-xzf', serverTar, '-C', stageDir, '--strip-components=1'], { onOutput: emit });
    if (res.code !== 0) throw new Error(`Failed to extract orca-server (exit ${res.code})`);
    fs.rmSync(serverTar, { force: true });

    if (includeWebClient !== false) {
      jobs.update(jobId, { step: 'download-web', percent: 60, message: '下载浏览器 Web 客户端资源' });
      emit(`Downloading ${debUrl}`);
      const debFile = path.join(tmpDir, 'orca.deb');
      res = await runCommand('curl', ['-fSL', '--connect-timeout', '15', '--max-time', '300', '-o', debFile, debUrl], { onOutput: emit });
      if (res.code === 0) {
        jobs.update(jobId, { step: 'extract-web', percent: 82, message: '提取 web-client 静态资源' });
        const debExtract = path.join(tmpDir, 'deb-extract');
        fs.mkdirSync(debExtract, { recursive: true });
        res = await runCommand('dpkg-deb', ['-x', debFile, debExtract], { onOutput: emit });
        if (res.code === 0) {
          const found = findFileRecursive(debExtract, 'web-index.html', 7);
          if (found) {
            const webDest = path.join(stageDir, 'web-client');
            fs.cpSync(path.dirname(found), webDest, { recursive: true });
            emit(`Extracted web-client from ${found}`);
          } else {
            emit('[warn] web-index.html not found inside .deb; continuing headless-only');
          }
        } else {
          emit(`[warn] dpkg-deb failed (exit ${res.code}); continuing headless-only`);
        }
        fs.rmSync(debFile, { force: true });
        fs.rmSync(debExtract, { recursive: true, force: true });
      } else {
        emit(`[warn] Failed to download .deb (exit ${res.code}); continuing headless-only`);
      }
    }

    jobs.update(jobId, { step: 'activate', percent: 94, message: '切换当前版本' });
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stageDir, targetDir);
    runtime.activateVersion(cleanVer);
    runtime.invalidateCache();
    runtime.writeState({
      activeVersion: cleanVer,
      activatedAt: new Date().toISOString(),
      hasWebClient: runtime.hasWebClient(targetDir)
    });
    installCliShim(configStore.loadConfig());

    jobs.update(jobId, {
      state: 'succeeded',
      step: 'done',
      percent: 100,
      finishedAt: new Date().toISOString(),
      message: `Orca v${cleanVer} 安装完成（webClient=${runtime.hasWebClient(targetDir)}）`
    });
    if (typeof onComplete === 'function') onComplete(cleanVer);
  } catch (err) {
    emit(`[error] ${err && err.message ? err.message : String(err)}`);
    jobs.update(jobId, {
      state: 'failed',
      step: 'error',
      finishedAt: new Date().toISOString(),
      error: err && err.message ? err.message : String(err)
    });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function removeCliShim(config) {
  const dir = (config && config.cliShimDir) || '/usr/local/sbin';
  try { fs.rmSync(path.join(dir, 'orca-ide'), { force: true }); } catch { /* ignore */ }
}

module.exports = { JobRegistry, installOrca, installCliShim, removeCliShim, findFileRecursive };
