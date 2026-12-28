'use strict';

/**
 * Configuration & secret store for reference-rag plugin.
 * Enforces:
 * - State/config/secrets isolated in LWT_VOLUME_DIR (never LWT_CODE_DIR)
 * - Read-only knowledge source path whitelist (prevents mounting /etc, /root)
 * - Memory & rate-limit guardrails to protect LWT host & ai-gateway
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveLib } = require('./runtime-lib');

const atomicFs = resolveLib('atomic-fs');

const VALID_MODES = ['embedded-remote', 'external-endpoint', 'docker-sidecar'];
const VALID_HW_PROFILES = ['auto', 'cpu', 'cuda', 'rocm', 'intel'];
const VALID_AUTH_MODES = ['platform-to-apikey', 'passthrough', 'anonymous'];
const FORBIDDEN_SOURCE_PREFIXES = ['/etc', '/root', '/proc', '/sys', '/dev', '/var/run'];

const DEFAULT_CONFIG = Object.freeze({
  mode: 'embedded-remote',
  externalUrl: '',
  embeddedBinaryPath: '',
  dockerImageTag: 'latest',
  hardwareProfile: 'auto',
  authStrategy: 'platform-to-apikey',
  // Remote embedding/chat endpoint (can point to LWT ai-gateway or external OpenAI-compatible API)
  remoteEmbeddingBaseUrl: '',
  remoteEmbeddingModel: 'text-embedding-3-small',
  remoteRerankBaseUrl: '',
  remoteRerankModel: '',
  // Anti-flapping & cross-impact guardrails
  gcHeapHardLimitMb: 384,
  indexerConcurrency: 2,
  indexerDebounceMs: 1500,
  indexerMaxWaitMs: 10000,
  indexerRpmLimit: 60,
  startupGraceMs: 20000,
  enableBm25Fallback: true,
  readOnlyObsidianVault: true,
  knowledgeSources: []
});

function getVolumeDir() {
  return (
    process.env.REFERENCERAG_VOLUME_DIR
    || process.env.LWT_VOLUME_DIR
    || path.resolve(__dirname, '..', 'storage')
  );
}

function getConfigPath(volumeDir = getVolumeDir()) {
  return path.join(volumeDir, 'config.json');
}

function getSecretsPath(volumeDir = getVolumeDir()) {
  return path.join(volumeDir, 'secrets.json');
}

function validateKnowledgeSourcePath(rawPath, volumeDir = getVolumeDir()) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { ok: false, error: '知识源路径不能为空' };
  const normalized = path.posix.normalize(rawPath.trim());
  if (!normalized.startsWith('/') || normalized.includes('..')) {
    return { ok: false, error: `知识源路径必须为合法绝对路径: ${rawPath}` };
  }
  for (const forbidden of FORBIDDEN_SOURCE_PREFIXES) {
    if (normalized === forbidden || normalized.startsWith(`${forbidden}/`)) {
      return { ok: false, error: `禁止挂载系统敏感目录: ${normalized}` };
    }
  }
  const allowedRoots = [
    path.posix.normalize(volumeDir),
    '/data/lwt/works'
  ];
  const obsidianVol = (process.env.LWT_VOLUME_OBSIDIAN_VAULT || '').trim();
  if (obsidianVol) {
    allowedRoots.push(path.posix.normalize(obsidianVol));
  }
  const allowed = allowedRoots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
  if (!allowed) {
    return { ok: false, error: `路径不在允许的知识源白名单内: ${normalized}` };
  }
  return { ok: true, path: normalized };
}

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeConfig(raw = {}, volumeDir = getVolumeDir()) {
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!VALID_MODES.includes(merged.mode)) merged.mode = DEFAULT_CONFIG.mode;
  if (!VALID_HW_PROFILES.includes(merged.hardwareProfile)) merged.hardwareProfile = DEFAULT_CONFIG.hardwareProfile;
  if (!VALID_AUTH_MODES.includes(merged.authStrategy)) merged.authStrategy = DEFAULT_CONFIG.authStrategy;

  merged.externalUrl = typeof merged.externalUrl === 'string' ? merged.externalUrl.trim().replace(/\/+$/, '') : '';
  merged.embeddedBinaryPath = typeof merged.embeddedBinaryPath === 'string' ? merged.embeddedBinaryPath.trim() : '';
  merged.remoteEmbeddingBaseUrl = typeof merged.remoteEmbeddingBaseUrl === 'string'
    ? merged.remoteEmbeddingBaseUrl.trim().replace(/\/+$/, '')
    : '';
  merged.remoteRerankBaseUrl = typeof merged.remoteRerankBaseUrl === 'string'
    ? merged.remoteRerankBaseUrl.trim().replace(/\/+$/, '')
    : '';

  merged.gcHeapHardLimitMb = clampInt(merged.gcHeapHardLimitMb, DEFAULT_CONFIG.gcHeapHardLimitMb, 128, 2048);
  merged.indexerConcurrency = clampInt(merged.indexerConcurrency, DEFAULT_CONFIG.indexerConcurrency, 1, 8);
  merged.indexerDebounceMs = clampInt(merged.indexerDebounceMs, DEFAULT_CONFIG.indexerDebounceMs, 300, 10000);
  merged.indexerMaxWaitMs = clampInt(merged.indexerMaxWaitMs, DEFAULT_CONFIG.indexerMaxWaitMs, 1000, 60000);
  merged.indexerRpmLimit = clampInt(merged.indexerRpmLimit, DEFAULT_CONFIG.indexerRpmLimit, 5, 600);
  merged.startupGraceMs = clampInt(merged.startupGraceMs, DEFAULT_CONFIG.startupGraceMs, 3000, 120000);
  merged.enableBm25Fallback = Boolean(merged.enableBm25Fallback);
  merged.readOnlyObsidianVault = Boolean(merged.readOnlyObsidianVault);

  const sources = Array.isArray(merged.knowledgeSources) ? merged.knowledgeSources : [];
  const validSources = [];
  for (const s of sources) {
    const check = validateKnowledgeSourcePath(s, volumeDir);
    if (check.ok && !validSources.includes(check.path)) validSources.push(check.path);
  }
  merged.knowledgeSources = validSources;
  return merged;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function loadConfig(volumeDir = getVolumeDir()) {
  const raw = readJsonSafe(getConfigPath(volumeDir), {});
  return normalizeConfig(raw, volumeDir);
}

function saveConfig(patch, volumeDir = getVolumeDir()) {
  const current = loadConfig(volumeDir);
  const next = normalizeConfig({ ...current, ...(patch || {}) }, volumeDir);
  fs.mkdirSync(volumeDir, { recursive: true });
  atomicFs.atomicWriteFileSync(getConfigPath(volumeDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function loadSecrets(volumeDir = getVolumeDir()) {
  const raw = readJsonSafe(getSecretsPath(volumeDir), {});
  return {
    upstreamApiKey: typeof raw.upstreamApiKey === 'string' ? raw.upstreamApiKey : '',
    remoteEmbeddingApiKey: typeof raw.remoteEmbeddingApiKey === 'string' ? raw.remoteEmbeddingApiKey : '',
    remoteRerankApiKey: typeof raw.remoteRerankApiKey === 'string' ? raw.remoteRerankApiKey : ''
  };
}

function saveSecrets(patch, volumeDir = getVolumeDir()) {
  const current = loadSecrets(volumeDir);
  const next = { ...current };
  for (const key of ['upstreamApiKey', 'remoteEmbeddingApiKey', 'remoteRerankApiKey']) {
    if (patch && typeof patch[key] === 'string' && !patch[key].includes('***')) {
      next[key] = patch[key].trim();
    }
  }
  fs.mkdirSync(volumeDir, { recursive: true });
  atomicFs.atomicWriteFileSync(getSecretsPath(volumeDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

module.exports = {
  DEFAULT_CONFIG,
  VALID_MODES,
  VALID_HW_PROFILES,
  VALID_AUTH_MODES,
  getVolumeDir,
  validateKnowledgeSourcePath,
  normalizeConfig,
  loadConfig,
  saveConfig,
  loadSecrets,
  saveSecrets
};
