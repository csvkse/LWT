'use strict';

/**
 * Claude Code credential hand-off for the IDE terminal.
 *
 * The IDE runs with HOME inside the plugin volume, so claude's own lookup of
 * `$HOME/.claude/settings.json` finds nothing and the CLI falls back to
 * api.anthropic.com — unreachable from this container — and fails with 403.
 *
 * Rather than copying the user's settings file into the plugin volume (which
 * would create a second plaintext copy of the token), we read one existing
 * settings.json, take only its `env` block, and hand the variables to the IDE
 * process. Nothing is written; rotation takes effect on the next IDE restart.
 *
 * All functions here are pure file readers so they can be unit tested without
 * spawning an IDE.
 */

const fs = require('node:fs');
const path = require('node:path');

/** Variable prefixes we are willing to forward. Anything else is ignored. */
const ALLOWED_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_'];

/**
 * Candidate settings files, in priority order.
 *
 * `explicit` wins when set. Otherwise prefer the CloudCLI volume (that is where
 * the operator configures a gateway today) and fall back to the platform
 * terminal's own config at /root.
 *
 * @param {{ explicit?: string, volumeDir: string, home?: string }} options
 * @returns {string[]}
 */
function candidateSources({ explicit, volumeDir, home = '/root' }) {
  const candidates = [];
  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  if (trimmed) {
    candidates.push(trimmed);
    return candidates;
  }
  const cloudcliVolume = path.join(path.dirname(volumeDir), 'cloudcli');
  candidates.push(path.join(cloudcliVolume, 'home', '.claude', 'settings.json'));
  candidates.push(path.join(home, '.claude', 'settings.json'));
  return candidates;
}

/**
 * Read a settings.json and return its `env` block filtered to the allowed
 * prefixes. Returns null when the file is missing, unparsable, or carries no
 * usable endpoint.
 *
 * @param {string} file
 * @returns {{ env: Record<string,string>, skipped: string[] } | null}
 */
function readClaudeEnv(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const source = parsed && typeof parsed === 'object' ? parsed.env : null;
  if (!source || typeof source !== 'object') return null;

  const env = {};
  const skipped = [];
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (!ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      skipped.push(key);
      continue;
    }
    env[key] = value;
  }

  // Without a base URL the file does not describe a reachable gateway; treat it
  // as unusable so the caller can try the next candidate.
  if (!env.ANTHROPIC_BASE_URL) return null;
  return { env, skipped };
}

/**
 * Resolve the first usable settings file and return its allowed env block.
 *
 * @param {{ explicit?: string, volumeDir: string, home?: string }} options
 * @returns {{ path: string, env: Record<string,string>, skipped: string[] } | null}
 */
function resolveClaudeEnv(options) {
  for (const file of candidateSources(options)) {
    const result = readClaudeEnv(file);
    if (result) return { path: file, env: result.env, skipped: result.skipped };
  }
  return null;
}

/**
 * Merge resolved values into an existing environment, never overriding a value
 * the operator already set explicitly in the container.
 *
 * @param {Record<string,string|undefined>} base
 * @param {Record<string,string>} resolved
 * @returns {{ env: Record<string,string>, applied: string[], preserved: string[] }}
 */
function applyClaudeEnv(base, resolved) {
  const env = { ...base };
  const applied = [];
  const preserved = [];
  for (const [key, value] of Object.entries(resolved)) {
    if (typeof env[key] === 'string' && env[key].length > 0) {
      preserved.push(key);
      continue;
    }
    env[key] = value;
    applied.push(key);
  }
  return { env, applied, preserved };
}

/** Log-safe description: names only, never values. */
function describeClaudeEnv(applied, preserved) {
  const parts = [];
  if (applied.length > 0) parts.push(`injected ${applied.join(', ')}`);
  if (preserved.length > 0) parts.push(`kept existing ${preserved.join(', ')}`);
  return parts.join('; ');
}

module.exports = {
  ALLOWED_PREFIXES,
  candidateSources,
  readClaudeEnv,
  resolveClaudeEnv,
  applyClaudeEnv,
  describeClaudeEnv
};
