'use strict';

const { probeUrl } = require('./readiness');

/**
 * DockerSidecarAdapter: optional high-tier adapter managing official
 * ghcr.io/csvkse/referencerag:{latest|cuda|rocm|intel} container via Docker CLI.
 */

const { execFile } = require('node:child_process');
const path = require('node:path');
const { detectHardwareProfile } = require('../strategies/hardware');

const CONTAINER_NAME = 'lwt-reference-rag-sidecar';

function runDocker(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile('docker', args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) return resolve({ ok: false, error: stderr || err.message, stdout: stdout || '' });
      resolve({ ok: true, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
    });
  });
}

class DockerSidecarAdapter {
  constructor(options = {}) {
    this.name = 'docker-sidecar';
    this.volumeDir = options.volumeDir;
    this.webPort = Number.parseInt(options.webPort || process.env.REFERENCERAG_WEB_PORT || '18127', 10);
  }

  async probe(config = {}) {
    const ver = await runDocker(['version', '--format', '{{.Server.Version}}'], 3000);
    if (!ver.ok) {
      return { ok: false, error: `Docker Engine 不可用: ${ver.error}` };
    }
    const hw = detectHardwareProfile(config.hardwareProfile || 'auto');
    return {
      ok: true,
      dockerVersion: ver.stdout,
      hardware: hw,
      image: `ghcr.io/csvkse/referencerag:${config.dockerImageTag || hw.imageTag}`,
      endpoint: `http://127.0.0.1:${this.webPort}`
    };
  }

  async start(config = {}) {
    const probed = await this.probe(config);
    if (!probed.ok) throw new Error(probed.error);

    await runDocker(['rm', '-f', CONTAINER_NAME], 5000);
    const args = [
      'run', '-d',
      '--name', CONTAINER_NAME,
      '--label', 'lwt.managed=true',
      '--label', 'lwt.plugin=reference-rag',
      '-p', `127.0.0.1:${this.webPort}:5000`,
      '-v', `${path.join(this.volumeDir, 'data')}:/app/data`,
      '-v', `${path.join(this.volumeDir, 'models')}:/app/models`,
      '-v', `${path.join(this.volumeDir, 'logs')}:/app/logs`,
      ...probed.hardware.dockerArgs,
      probed.image
    ];
    const res = await runDocker(args, 30000);
    if (!res.ok) throw new Error(`启动侧车容器失败: ${res.error}`);
    return { endpoint: `http://127.0.0.1:${this.webPort}`, containerId: res.stdout };
  }

  async stop() {
    await runDocker(['rm', '-f', CONTAINER_NAME], 10000);
  }

  async healthCheck() {
    const res = await runDocker(['inspect', '-f', '{{.State.Running}}', CONTAINER_NAME], 3000);
    if (!res.ok || res.stdout !== 'true') return { ok: false, error: res.error || 'Sidecar stopped' };
    return probeUrl(this.getEndpoint() + '/api/system/health');
  }

  getEndpoint() {
    return `http://127.0.0.1:${this.webPort}`;
  }

  async getLogs(tail = 50) {
    const res = await runDocker(['logs', '--tail', String(tail), CONTAINER_NAME], 5000);
    return res.ok ? res.stdout.split(/\r?\n/) : [`[err] ${res.error}`];
  }
}

module.exports = { DockerSidecarAdapter, CONTAINER_NAME };
