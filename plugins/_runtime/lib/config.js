'use strict';

/**
 * Shared configuration and secret storage for LWT plugin bridges.
 *
 * Two files, both inside the plugin data volume:
 *   config.json   — non-sensitive settings, safe to show and export.
 *   secrets.json  — tokens and keys, mode 0600, never echoed.
 *
 * Keeping secrets out of plugin.json means a manifest edit, plugin reimport or
 * hot update can never leak them into Git.
 *
 * Usage:
 *   const { createConfigStore } = require('/opt/lwt/lib/config');
 *   const store = createConfigStore({ volumeDir, defaults, secretFields, validate });
 *
 * This module reads no LWT_* environment variables and writes no stdout: every
 * deployment fact arrives through `opts`, so the store is testable in isolation.
 *
 * @module lwt-plugin-runtime/config
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** API contract version; plugins assert this at startup (see plan §11 R1). */
const API_VERSION = 1;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Atomic write: same-directory temp file, then rename. */
function writeJsonAtomic(file, value, mode) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: mode || 0o600 });
  fs.renameSync(tmp, file);
  if (mode) {
    try { fs.chmodSync(file, mode); } catch { /* best effort on non-POSIX */ }
  }
}

/**
 * Build a config store bound to one plugin volume.
 *
 * @param {object} opts
 * @param {string} opts.volumeDir         Plugin data volume root.
 * @param {object} opts.defaults          Non-sensitive default configuration.
 * @param {string[]} [opts.secretFields]  Fields never stored in config.json.
 * @param {(merged: object) => object} [opts.validate]  Normalise/validate; throw to reject.
 * @param {(input: object) => object} [opts.pick]       Project an incoming patch onto known keys.
 */
function createConfigStore(opts) {
  if (!opts || typeof opts.volumeDir !== 'string' || opts.volumeDir.length === 0) {
    throw new TypeError('createConfigStore: volumeDir is required');
  }
  const volumeDir = opts.volumeDir;
  const defaults = opts.defaults || {};
  const secretFields = Array.isArray(opts.secretFields) ? [...opts.secretFields] : [];
  const validate = typeof opts.validate === 'function' ? opts.validate : (merged) => merged;

  // Default projection: keep only keys the defaults declare, and only values of
  // a compatible primitive type. Plugins needing stricter rules pass `pick`.
  const pick = typeof opts.pick === 'function'
    ? opts.pick
    : (input) => {
      const out = {};
      if (!input || typeof input !== 'object') return out;
      for (const key of Object.keys(defaults)) {
        if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
        const value = input[key];
        if (typeof value === typeof defaults[key] && value !== null) out[key] = value;
      }
      return out;
    };

  const configPath = path.join(volumeDir, 'config.json');
  const secretsPath = path.join(volumeDir, 'secrets.json');

  /** Strip secret fields so a key can never travel through config.json. */
  function withoutSecrets(value) {
    const copy = { ...value };
    for (const field of secretFields) delete copy[field];
    return copy;
  }

  function loadConfig() {
    const stored = readJson(configPath, {});
    const merged = { ...defaults, ...pick(stored) };
    // `validate` normalises whatever is in effect, including untouched defaults,
    // so derived fields (e.g. a computed allowRemote) always exist. A plugin's
    // defaults must therefore themselves be valid — see the contract in §6.1.
    return withoutSecrets(validate(merged));
  }

  function saveConfig(patch) {
    const merged = { ...loadConfig(), ...pick(patch) };
    // validate throws on bad input; nothing is written in that case.
    const normalised = withoutSecrets(validate(merged));
    writeJsonAtomic(configPath, normalised, 0o600);
    return normalised;
  }

  function loadSecrets() {
    const stored = readJson(secretsPath, {});
    if (!stored.bridgeToken) {
      stored.bridgeToken = crypto.randomBytes(24).toString('hex');
      writeJsonAtomic(secretsPath, stored, 0o600);
    }
    return stored;
  }

  function saveSecrets(patch) {
    const current = loadSecrets();
    const next = { ...current };
    for (const field of secretFields) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, field)) {
        next[field] = typeof patch[field] === 'string' ? patch[field].trim() : '';
      }
    }
    if (!next.bridgeToken) next.bridgeToken = crypto.randomBytes(24).toString('hex');
    writeJsonAtomic(secretsPath, next, 0o600);
    return next;
  }

  /**
   * Config as the API returns it: secret fields replaced by `<field>Set` flags.
   * Never returns a secret value.
   */
  function publicView(config, secrets) {
    const redacted = { ...(config || loadConfig()) };
    const sec = secrets || loadSecrets();
    for (const field of secretFields) redacted[`${field}Set`] = Boolean(sec[field]);
    return redacted;
  }

  return {
    API_VERSION,
    volumeDir,
    configPath,
    secretsPath,
    defaults,
    secretFields,
    loadConfig,
    saveConfig,
    loadSecrets,
    saveSecrets,
    publicView,
    withoutSecrets,
    writeJsonAtomic,
    readJson,
    ensureDir
  };
}

module.exports = {
  API_VERSION,
  createConfigStore,
  ensureDir,
  readJson,
  writeJsonAtomic
};
